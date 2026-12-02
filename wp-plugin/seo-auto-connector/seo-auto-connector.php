<?php
/**
 * Plugin Name: SEO Auto Matrix Connector
 * Plugin URI: https://github.com/night-of-sen/seo-auto
 * Description: One-click connector for SEO Matrix Pipeline. Provides an authenticated /wp-json/seo-auto/v1/ingest endpoint, automatic Featured Image sideloading, Yoast & Rank Math SEO meta writing, FAQ JSON-LD preservation, and built-in virtual IndexNow verification.
 * Version: 1.0.0
 * Author: SEO Auto Matrix
 * License: MIT
 */

if (!defined('ABSPATH')) {
    exit;
}

define('SEO_AUTO_OPT_TOKEN', 'seo_auto_connector_token');
define('SEO_AUTO_OPT_INDEXNOW', 'seo_auto_connector_indexnow_key');
define('SEO_AUTO_OPT_CATEGORY', 'seo_auto_connector_default_category');

/**
 * Generate secure token & IndexNow key automatically on plugin activation.
 */
function seo_auto_connector_activate() {
    if (!get_option(SEO_AUTO_OPT_TOKEN)) {
        update_option(SEO_AUTO_OPT_TOKEN, bin2hex(random_bytes(24)), false);
    }
    if (!get_option(SEO_AUTO_OPT_INDEXNOW)) {
        update_option(SEO_AUTO_OPT_INDEXNOW, bin2hex(random_bytes(16)), false);
    }
    if (!get_option(SEO_AUTO_OPT_CATEGORY)) {
        update_option(SEO_AUTO_OPT_CATEGORY, (int) get_option('default_category', 1), false);
    }
}
register_activation_hook(__FILE__, 'seo_auto_connector_activate');

// Ensure options exist even if installed via manual copy
add_action('init', function () {
    if (!get_option(SEO_AUTO_OPT_TOKEN) || !get_option(SEO_AUTO_OPT_INDEXNOW)) {
        seo_auto_connector_activate();
    }
}, 1);

/**
 * Serve virtual /<indexnow_key>.txt automatically — zero FTP upload needed!
 */
add_action('init', function () {
    $key = get_option(SEO_AUTO_OPT_INDEXNOW);
    if (!$key || empty($_SERVER['REQUEST_URI'])) {
        return;
    }
    $path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
    if ($path === '/' . $key . '.txt') {
        status_header(200);
        header('Content-Type: text/plain; charset=utf-8');
        echo $key;
        exit;
    }
}, 0);

/**
 * Register REST API endpoint: POST /wp-json/seo-auto/v1/ingest
 */
add_action('rest_api_init', function () {
    register_rest_route('seo-auto/v1', '/ingest', [
        'methods'             => 'POST',
        'callback'            => 'seo_auto_connector_handle_ingest',
        'permission_callback' => 'seo_auto_connector_check_auth',
    ]);
});

function seo_auto_connector_check_auth(WP_REST_Request $request) {
    $expected = (string) get_option(SEO_AUTO_OPT_TOKEN, '');
    if ($expected === '') {
        return new WP_Error('seo_auto_unconfigured', 'Connector token is not configured.', ['status' => 500]);
    }

    $auth = (string) $request->get_header('authorization');
    if (stripos($auth, 'Bearer ') !== 0) {
        return new WP_Error('seo_auto_unauthorized', 'Missing Bearer token.', ['status' => 401]);
    }

    $provided = trim(substr($auth, 7));
    if (!hash_equals($expected, $provided)) {
        return new WP_Error('seo_auto_unauthorized', 'Invalid Bearer token.', ['status' => 401]);
    }

    return true;
}

function seo_auto_connector_handle_ingest(WP_REST_Request $request) {
    $data = $request->get_json_params();
    if (!is_array($data) || empty($data['title']) || empty($data['content_html'])) {
        return new WP_Error('seo_auto_bad_request', 'title and content_html are required.', ['status' => 400]);
    }

    $title       = sanitize_text_field($data['title']);
    $slug        = !empty($data['slug']) ? sanitize_title($data['slug']) : sanitize_title($title);
    $status      = in_array($data['status'] ?? 'publish', ['publish', 'draft', 'pending'], true)
        ? $data['status']
        : 'publish';
    $contentHtml = (string) $data['content_html'];
    $metaTitle   = sanitize_text_field($data['meta_title'] ?? $title);
    $metaDesc    = sanitize_text_field($data['meta_description'] ?? '');
    $focusKw     = sanitize_text_field($data['focus_keyword'] ?? '');
    $tags        = is_array($data['tags'] ?? null) ? array_map('sanitize_text_field', $data['tags']) : [];

    // Lookup existing post by slug for clean UPSERT
    $existing = get_page_by_path($slug, OBJECT, 'post');
    $defaultCat = (int) get_option(SEO_AUTO_OPT_CATEGORY, (int) get_option('default_category', 1));

    $postArgs = [
        'post_title'   => $title,
        'post_name'    => $slug,
        'post_content' => $contentHtml,
        'post_excerpt' => $metaDesc,
        'post_status'  => $status,
        'post_type'    => 'post',
    ];

    if ($existing) {
        $postArgs['ID'] = $existing->ID;
    } else {
        $postArgs['post_category'] = [$defaultCat];
    }

    // Preserve JSON-LD <script type="application/ld+json"> and inline styling during insert
    kses_remove_filters();
    $postId = $existing ? wp_update_post($postArgs, true) : wp_insert_post($postArgs, true);
    kses_init_filters();

    if (is_wp_error($postId)) {
        return new WP_Error('seo_auto_insert_failed', $postId->get_error_message(), ['status' => 500]);
    }

    // Assign tags
    if (!empty($tags)) {
        wp_set_post_tags($postId, $tags, false);
    }

    // Write both Yoast SEO and Rank Math meta fields natively
    update_post_meta($postId, '_yoast_wpseo_title', $metaTitle);
    update_post_meta($postId, '_yoast_wpseo_metadesc', $metaDesc);
    update_post_meta($postId, '_yoast_wpseo_focuskw', $focusKw);

    update_post_meta($postId, 'rank_math_title', $metaTitle);
    update_post_meta($postId, 'rank_math_description', $metaDesc);
    update_post_meta($postId, 'rank_math_focus_keyword', $focusKw);

    // Sideload featured image into WP Media Library (best-effort, non-blocking)
    $featuredMediaId = null;
    $img = $data['featured_image'] ?? null;
    if (is_array($img) && !empty($img['url']) && filter_var($img['url'], FILTER_VALIDATE_URL)) {
        require_once ABSPATH . 'wp-admin/includes/media.php';
        require_once ABSPATH . 'wp-admin/includes/file.php';
        require_once ABSPATH . 'wp-admin/includes/image.php';

        $mediaId = media_sideload_image($img['url'], $postId, $img['alt'] ?? $title, 'id');
        if (!is_wp_error($mediaId) && is_numeric($mediaId)) {
            $featuredMediaId = (int) $mediaId;
            set_post_thumbnail($postId, $featuredMediaId);
            if (!empty($img['alt'])) {
                update_post_meta($featuredMediaId, '_wp_attachment_image_alt', sanitize_text_field($img['alt']));
            }
        }
    }

    return new WP_REST_Response([
        'id'                => (string) $postId,
        'url'               => get_permalink($postId),
        'status'            => get_post_status($postId),
        'featured_media_id' => $featuredMediaId,
    ], 200);
}

/**
 * WP Admin Settings Page: Settings -> SEO Auto 连接器
 */
add_action('admin_menu', function () {
    add_options_page(
        'SEO Auto 连接器',
        'SEO Auto 连接器',
        'manage_options',
        'seo-auto-connector',
        'seo_auto_connector_render_settings'
    );
});

function seo_auto_connector_render_settings() {
    if (!current_user_can('manage_options')) {
        return;
    }

    if (isset($_POST['seo_auto_action']) && check_admin_referer('seo_auto_settings_nonce')) {
        if ($_POST['seo_auto_action'] === 'save_category' && isset($_POST['default_category'])) {
            update_option(SEO_AUTO_OPT_CATEGORY, (int) $_POST['default_category'], false);
            echo '<div class="notice notice-success"><p>默认分类已保存。</p></div>';
        } elseif ($_POST['seo_auto_action'] === 'regen_token') {
            update_option(SEO_AUTO_OPT_TOKEN, bin2hex(random_bytes(24)), false);
            echo '<div class="notice notice-warning"><p>已重新生成 Bearer Token，请同步更新 SEO Matrix 中控台中的 Token。</p></div>';
        }
    }

    $webhookUrl  = rest_url('seo-auto/v1/ingest');
    $token       = get_option(SEO_AUTO_OPT_TOKEN, '');
    $indexNowKey = get_option(SEO_AUTO_OPT_INDEXNOW, '');
    $indexNowUrl = home_url('/' . $indexNowKey . '.txt');
    $currentCat  = (int) get_option(SEO_AUTO_OPT_CATEGORY, 1);
    $categories  = get_categories(['hide_empty' => false]);
    ?>
    <div class="wrap">
      <h1>⚡ SEO Auto Matrix 连接器</h1>
      <p>无需手动配置应用程序密码、MU-Plugin 或上传 IndexNow 文件。直接复制下面两项粘贴到 <strong>SEO Matrix 中控台</strong>（对接类型选择 <code>自建站 Webhook</code>）即可全自动发文！</p>

      <table class="form-table" role="presentation">
        <tr>
          <th scope="row">Webhook 接收地址</th>
          <td>
            <input type="text" readonly class="large-text code" value="<?php echo esc_attr($webhookUrl); ?>" onclick="this.select();" />
            <p class="description">粘贴到 SEO Matrix 中控台的 <strong>自建站接收接口 (Webhook URL)</strong>。</p>
          </td>
        </tr>
        <tr>
          <th scope="row">Bearer Token</th>
          <td>
            <input type="text" readonly class="large-text code" value="<?php echo esc_attr($token); ?>" onclick="this.select();" />
            <p class="description">粘贴到 SEO Matrix 中控台的 <strong>Bearer Token</strong>。</p>
            <form method="post" style="margin-top:8px;">
              <?php wp_nonce_field('seo_auto_settings_nonce'); ?>
              <input type="hidden" name="seo_auto_action" value="regen_token" />
              <button type="submit" class="button" onclick="return confirm('确认重新生成 Token？旧 Token 将立即失效。');">🔄 重新生成 Token</button>
            </form>
          </td>
        </tr>
        <tr>
          <th scope="row">IndexNow Key（已自动生效）</th>
          <td>
            <input type="text" readonly class="regular-text code" value="<?php echo esc_attr($indexNowKey); ?>" onclick="this.select();" />
            <p class="description">验证文件已自动托管在：<a href="<?php echo esc_url($indexNowUrl); ?>" target="_blank"><?php echo esc_html($indexNowUrl); ?></a>（无需 FTP 上传）。</p>
          </td>
        </tr>
        <tr>
          <th scope="row">默认文章分类</th>
          <td>
            <form method="post">
              <?php wp_nonce_field('seo_auto_settings_nonce'); ?>
              <input type="hidden" name="seo_auto_action" value="save_category" />
              <select name="default_category">
                <?php foreach ($categories as $cat) : ?>
                  <option value="<?php echo (int) $cat->term_id; ?>" <?php selected($currentCat, (int) $cat->term_id); ?>>
                    <?php echo esc_html($cat->name); ?> (ID: <?php echo (int) $cat->term_id; ?>)
                  </option>
                <?php endforeach; ?>
              </select>
              <button type="submit" class="button button-primary">保存分类</button>
            </form>
          </td>
        </tr>
      </table>
    </div>
    <?php
}
