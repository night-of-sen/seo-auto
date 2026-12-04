<?php
/**
 * Plugin Name: SEO Auto Matrix Connector
 * Plugin URI: https://github.com/night-of-sen/seo-auto
 * Description: One-click connector for SEO Matrix Pipeline. Provides an authenticated /wp-json/seo-auto/v1/ingest endpoint, automatic Featured Image sideloading, Yoast & Rank Math SEO meta writing, FAQ JSON-LD preservation, and built-in virtual IndexNow verification.
 * Version: 1.3.2
 * Author: SEO Auto Matrix
 * License: MIT
 */

if (!defined('ABSPATH')) {
    exit;
}

define('SEO_AUTO_OPT_TOKEN', 'seo_auto_connector_token');
define('SEO_AUTO_OPT_INDEXNOW', 'seo_auto_connector_indexnow_key');
define('SEO_AUTO_OPT_CATEGORY', 'seo_auto_connector_default_category');
define('SEO_AUTO_OPT_POST_TYPE', 'seo_auto_connector_post_type');
define('SEO_AUTO_OPT_TEMPLATE', 'seo_auto_connector_post_template');
define('SEO_AUTO_OPT_ELEMENTOR', 'seo_auto_connector_elementor_mode');
define('SEO_AUTO_OPT_HUB_ENABLED', 'seo_auto_connector_hub_enabled');
define('SEO_AUTO_OPT_HUB_URL', 'seo_auto_connector_hub_url');
define('SEO_AUTO_OPT_HUB_SITE_ID', 'seo_auto_connector_hub_site_id');
define('SEO_AUTO_OPT_HUB_TOKEN', 'seo_auto_connector_hub_token');
$GLOBALS['seo_auto_ingesting'] = false;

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
    if (!get_option(SEO_AUTO_OPT_POST_TYPE)) {
        update_option(SEO_AUTO_OPT_POST_TYPE, 'post', false);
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
    $rawContentHtml = (string) $data['content_html'];
    // Extract JSON-LD <script> blocks out of visible HTML so Elementor/wp_kses_post NEVER leaks raw JSON text
    $jsonLdBlocks = [];
    $contentHtml  = preg_replace_callback(
        '/<script\b[^>]*type=["\']application\/ld\+json["\'][^>]*>(.*?)<\/script>/is',
        function ($m) use (&$jsonLdBlocks) {
            $json = trim($m[1]);
            if ($json !== '') {
                $jsonLdBlocks[] = $json;
            }
            return '';
        },
        $rawContentHtml
    );
    $metaTitle   = sanitize_text_field($data['meta_title'] ?? $title);
    $metaDesc    = sanitize_text_field($data['meta_description'] ?? '');
    $focusKw     = sanitize_text_field($data['focus_keyword'] ?? '');
    $tags        = is_array($data['tags'] ?? null) ? array_map('sanitize_text_field', $data['tags']) : [];

    $postType   = sanitize_key((string) get_option(SEO_AUTO_OPT_POST_TYPE, 'post')) ?: 'post';
    $defaultCat = (int) get_option(SEO_AUTO_OPT_CATEGORY, (int) get_option('default_category', 1));
    $template   = sanitize_text_field((string) get_option(SEO_AUTO_OPT_TEMPLATE, ''));

    // Lookup existing post by slug within the configured post_type for clean UPSERT
    $existing = get_page_by_path($slug, OBJECT, $postType);

    $postArgs = [
        'post_title'   => $title,
        'post_name'    => $slug,
        'post_content' => $contentHtml,
        'post_excerpt' => $metaDesc,
        'post_status'  => $status,
        'post_type'    => $postType,
    ];

    if ($existing) {
        $postArgs['ID'] = $existing->ID;
    } elseif ($postType === 'post') {
        $postArgs['post_category'] = [$defaultCat];
    }

    // Set anti-loop guard during insert/update
    $GLOBALS['seo_auto_ingesting'] = true;
    kses_remove_filters();
    $postId = $existing ? wp_update_post($postArgs, true) : wp_insert_post($postArgs, true);
    kses_init_filters();
    $GLOBALS['seo_auto_ingesting'] = false;

    if (is_wp_error($postId)) {
        return new WP_Error('seo_auto_insert_failed', $postId->get_error_message(), ['status' => 500]);
    }

    // Store extracted JSON-LD cleanly in post meta for <head> output
    if (!empty($jsonLdBlocks)) {
        update_post_meta($postId, '_seo_auto_jsonld', wp_slash(wp_json_encode($jsonLdBlocks)));
    }

    // Apply selected theme/Elementor template if configured
    if ($template !== '' && $template !== 'default') {
        update_post_meta($postId, '_wp_page_template', $template);
    }

    // Assign tags if supported by this post type
    if (!empty($tags) && is_object_in_taxonomy($postType, 'post_tag')) {
        wp_set_post_tags($postId, $tags, false);
    }

    // Write both Yoast SEO and Rank Math meta fields natively
    update_post_meta($postId, '_yoast_wpseo_title', $metaTitle);
    update_post_meta($postId, '_yoast_wpseo_metadesc', $metaDesc);
    update_post_meta($postId, '_yoast_wpseo_focuskw', $focusKw);

    update_post_meta($postId, 'rank_math_title', $metaTitle);
    update_post_meta($postId, 'rank_math_description', $metaDesc);
    update_post_meta($postId, 'rank_math_focus_keyword', $focusKw);

    // Sideload featured image into WP Media Library (supports extensionless Unsplash/CDN URLs)
    $featuredMediaId = null;
    $img = $data['featured_image'] ?? null;
    if (is_array($img) && !empty($img['url']) && filter_var($img['url'], FILTER_VALIDATE_URL)) {
        require_once ABSPATH . 'wp-admin/includes/media.php';
        require_once ABSPATH . 'wp-admin/includes/file.php';
        require_once ABSPATH . 'wp-admin/includes/image.php';

        $tmpFile = download_url($img['url'], 25);
        if (!is_wp_error($tmpFile)) {
            $mime = function_exists('wp_get_image_mime') ? wp_get_image_mime($tmpFile) : 'image/jpeg';
            $ext  = ($mime === 'image/png') ? 'png' : (($mime === 'image/webp') ? 'webp' : 'jpg');
            $fileArray = [
                'name'     => sanitize_file_name($slug . '.' . $ext),
                'tmp_name' => $tmpFile,
            ];
            $mediaId = media_handle_sideload($fileArray, $postId, $img['alt'] ?? $title);
            if (is_wp_error($mediaId)) {
                @unlink($tmpFile);
            } elseif (is_numeric($mediaId)) {
                $featuredMediaId = (int) $mediaId;
                set_post_thumbnail($postId, $featuredMediaId);
                if (!empty($img['alt'])) {
                    update_post_meta($featuredMediaId, '_wp_attachment_image_alt', sanitize_text_field($img['alt']));
                }
            }
        }
    }

    // Mark post as managed by SEO Auto Connector
    update_post_meta($postId, '_seo_auto_managed', '1');

    // Universal Elementor Auto-Boxed Mode: wrap content in a native boxed Elementor Section -> Column -> Text Editor
    $elementorApplied = false;
    $elementorMode    = get_option(SEO_AUTO_OPT_ELEMENTOR, '1') === '1';
    if ($elementorMode && defined('ELEMENTOR_VERSION')) {
        $secId = substr(md5('sec-' . $postId), 0, 7);
        $colId = substr(md5('col-' . $postId), 0, 7);
        $widId = substr(md5('wid-' . $postId), 0, 7);

        $elementorData = [
            [
                'id'       => $secId,
                'elType'   => 'section',
                'isInner'  => false,
                'settings' => [
                    'layout'        => 'boxed',
                    'content_width' => ['unit' => 'px', 'size' => 1140, 'sizes' => []],
                    'padding'       => [
                        'unit'     => 'px',
                        'top'      => '36',
                        'right'    => '20',
                        'bottom'   => '48',
                        'left'     => '20',
                        'isLinked' => false,
                    ],
                ],
                'elements' => [
                    [
                        'id'       => $colId,
                        'elType'   => 'column',
                        'isInner'  => false,
                        'settings' => ['_column_size' => 100],
                        'elements' => [
                            [
                                'id'         => $widId,
                                'elType'     => 'widget',
                                'widgetType' => 'text-editor',
                                'settings'   => [
                                    'editor' => $contentHtml,
                                ],
                                'elements'   => [],
                            ],
                        ],
                    ],
                ],
            ],
        ];

        update_post_meta($postId, '_elementor_edit_mode', 'builder');
        update_post_meta($postId, '_elementor_template_type', 'wp-post');
        update_post_meta($postId, '_elementor_version', ELEMENTOR_VERSION);
        update_post_meta($postId, '_elementor_data', wp_slash(wp_json_encode($elementorData)));
        update_post_meta($postId, '_elementor_page_settings', []);

        // Compile Elementor post CSS immediately so frontend renders boxed layout on first load
        if (class_exists('\Elementor\Core\Files\CSS\Post')) {
            try {
                $postCss = new \Elementor\Core\Files\CSS\Post($postId);
                $postCss->update();
            } catch (\Throwable $e) {
                // Non-fatal: Elementor will regenerate CSS on first visit
            }
        }
        $elementorApplied = true;
    }

    return new WP_REST_Response([
        'id'                => (string) $postId,
        'url'               => get_permalink($postId),
        'status'            => get_post_status($postId),
        'post_type'         => $postType,
        'featured_media_id' => $featuredMediaId,
        'elementor_applied' => $elementorApplied,
    ], 200);
}

/**
 * Output extracted FAQ/Article JSON-LD cleanly inside <head> + clean collapsible FAQ accordion CSS.
 */
add_action('wp_head', function () {
    if (!is_singular()) {
        return;
    }
    $postId = get_queried_object_id();
    if (!$postId) {
        return;
    }
    $rawMeta = get_post_meta($postId, '_seo_auto_jsonld', true);
    if (is_string($rawMeta) && $rawMeta !== '') {
        $blocks = json_decode($rawMeta, true);
        if (is_array($blocks)) {
            foreach ($blocks as $json) {
                if (is_string($json) && trim($json) !== '') {
                    echo "\n<script type=\"application/ld+json\">" . $json . "</script>\n";
                }
            }
        }
    }
    if (get_post_meta($postId, '_seo_auto_managed', true) === '1') {
        echo "<style>
.seo-article details, .seo-wp-article details { border:1px solid #e2e8f0; border-radius:8px; margin-bottom:10px; padding:12px 16px; background:#f8fafc; }
.seo-article details summary, .seo-wp-article details summary { cursor:pointer; font-weight:700; color:#0f172a; list-style:none; display:flex; justify-content:space-between; align-items:center; }
.seo-article details summary::-webkit-details-marker, .seo-wp-article details summary::-webkit-details-marker { display:none; }
.seo-article details summary::after, .seo-wp-article details summary::after { content:'+'; font-size:1.2em; font-weight:700; color:#2563eb; margin-left:12px; }
.seo-article details[open] summary::after, .seo-wp-article details[open] summary::after { content:'−'; }
</style>\n";
    }
}, 20);

/**
 * Strip any leaked raw schema.org JSON-LD text (from older posts published before v1.3.1).
 */
function seo_auto_strip_leaked_jsonld($html) {
    if (!is_string($html) || strpos($html, '"@context"') === false) {
        return $html;
    }
    $html = preg_replace('/<p[^>]*>\s*\{\s*["&][^<]*"@context"[^<]*"schema\.org"[\s\S]*?\}\s*<\/p>/i', '', $html);
    $html = preg_replace('/\{\s*"@context"\s*:\s*"https?:\/\/schema\.org"\s*,\s*"@type"\s*:\s*"FAQPage"[\s\S]*?\}\s*\]\s*\}/i', '', $html);
    return $html;
}

add_filter('elementor/widget/render_content', function ($content) {
    return seo_auto_strip_leaked_jsonld($content);
}, 20);

/**
 * Universal layout safety net: clean leaked JSON-LD and ensure centered container for non-Elementor posts.
 */
add_filter('the_content', function ($content) {
    if (!is_singular() || !in_the_loop() || !is_main_query()) {
        return $content;
    }
    $content = seo_auto_strip_leaked_jsonld($content);
    $postId  = get_the_ID();
    if (!$postId || get_post_meta($postId, '_seo_auto_managed', true) !== '1') {
        return $content;
    }
    if (get_post_meta($postId, '_elementor_edit_mode', true) === 'builder') {
        return $content;
    }
    if (strpos($content, 'max-width:') !== false) {
        return $content;
    }
    return '<div class="seo-auto-boxed-wrap" style="max-width:960px;width:100%;margin:0 auto;padding:24px 20px;box-sizing:border-box;overflow-wrap:break-word;">' . $content . '</div>';
}, 20);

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
        if ($_POST['seo_auto_action'] === 'save_publish_opts') {
            if (isset($_POST['seo_auto_default_category'])) {
                update_option(SEO_AUTO_OPT_CATEGORY, (int) $_POST['seo_auto_default_category'], false);
            }
            if (isset($_POST['seo_auto_post_type'])) {
                update_option(SEO_AUTO_OPT_POST_TYPE, sanitize_key($_POST['seo_auto_post_type']), false);
            }
            if (isset($_POST['seo_auto_post_template'])) {
                update_option(SEO_AUTO_OPT_TEMPLATE, sanitize_text_field($_POST['seo_auto_post_template']), false);
            }
            update_option(SEO_AUTO_OPT_ELEMENTOR, isset($_POST['seo_auto_elementor_mode']) ? '1' : '0', false);
            update_option(SEO_AUTO_OPT_HUB_ENABLED, isset($_POST['seo_auto_hub_enabled']) ? '1' : '0', false);
            if (isset($_POST['seo_auto_hub_url'])) {
                update_option(SEO_AUTO_OPT_HUB_URL, esc_url_raw(trim($_POST['seo_auto_hub_url'])), false);
            }
            if (isset($_POST['seo_auto_hub_site_id'])) {
                update_option(SEO_AUTO_OPT_HUB_SITE_ID, sanitize_key($_POST['seo_auto_hub_site_id']), false);
            }
            if (isset($_POST['seo_auto_hub_token'])) {
                update_option(SEO_AUTO_OPT_HUB_TOKEN, sanitize_text_field(trim($_POST['seo_auto_hub_token'])), false);
            }
            echo '<div class="notice notice-success"><p>发布设置（文章类型 / 分类 / 模板 / Elementor / 主动回调）已保存。</p></div>';
        } elseif ($_POST['seo_auto_action'] === 'regen_token') {
            update_option(SEO_AUTO_OPT_TOKEN, bin2hex(random_bytes(24)), false);
            echo '<div class="notice notice-warning"><p>已重新生成 Bearer Token，请同步更新 SEO Matrix 中控台中的 Token。</p></div>';
        }
    }

    $webhookUrl       = rest_url('seo-auto/v1/ingest');
    $token            = get_option(SEO_AUTO_OPT_TOKEN, '');
    $indexNowKey      = get_option(SEO_AUTO_OPT_INDEXNOW, '');
    $indexNowUrl      = home_url('/' . $indexNowKey . '.txt');
    $currentCat       = (int) get_option(SEO_AUTO_OPT_CATEGORY, 1);
    $currentType      = (string) get_option(SEO_AUTO_OPT_POST_TYPE, 'post');
    $currentTpl       = (string) get_option(SEO_AUTO_OPT_TEMPLATE, 'default');
    $elementorMode    = get_option(SEO_AUTO_OPT_ELEMENTOR, '1') === '1';
    $hubEnabled       = get_option(SEO_AUTO_OPT_HUB_ENABLED, '0') === '1';
    $hubUrl           = (string) get_option(SEO_AUTO_OPT_HUB_URL, '');
    $hubSiteId        = (string) get_option(SEO_AUTO_OPT_HUB_SITE_ID, '');
    $hubToken         = (string) get_option(SEO_AUTO_OPT_HUB_TOKEN, '');
    $hasElementor     = defined('ELEMENTOR_VERSION');
    $categories       = get_categories(['hide_empty' => false]);
    $postTypes        = get_post_types(['public' => true], 'objects');
    $templates        = wp_get_theme()->get_page_templates(null, $currentType);
    ?>
    <div class="wrap">
      <h1>⚡ SEO Auto Matrix 连接器 (v1.3.2)</h1>
      <p>直接复制下面三项粘贴到 <strong>SEO Matrix 中控台</strong>（对接方式选 <code>通用 Webhook / WP 插件</code>，前端风格选 <code>WordPress / Elementor 主题原生继承</code>）即可无缝继承主题与 Elementor 样式！</p>

      <table class="form-table" role="presentation">
        <tr>
          <th scope="row">Webhook 接收地址</th>
          <td>
            <input type="text" readonly class="large-text code" value="<?php echo esc_attr($webhookUrl); ?>" onclick="this.select();" />
            <p class="description">粘贴到 SEO Matrix 中控台的 <strong>接收接口 (Webhook URL)</strong>。</p>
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
      </table>

      <hr />
      <h2>📝 文章类型、路径、Elementor 与手动发文回调设置</h2>
      <form method="post" autocomplete="off">
        <?php wp_nonce_field('seo_auto_settings_nonce'); ?>
        <input type="hidden" name="seo_auto_action" value="save_publish_opts" />
        <table class="form-table" role="presentation">
          <tr>
            <th scope="row">目标文章类型 (Post Type)</th>
            <td>
              <select name="seo_auto_post_type">
                <?php foreach ($postTypes as $pt) : ?>
                  <?php if ($pt->name === 'attachment') continue; ?>
                  <option value="<?php echo esc_attr($pt->name); ?>" <?php selected($currentType, $pt->name); ?>>
                    <?php echo esc_html($pt->labels->singular_name . ' (' . $pt->name . ')'); ?>
                  </option>
                <?php endforeach; ?>
              </select>
              <p class="description">如果你的主题把新闻/博客放在自定义类型（如 <code>news</code> / <code>blog</code>）下，在这里切换即可自动匹配原站 URL 前缀和 Elementor 模板。</p>
            </td>
          </tr>
          <tr>
            <th scope="row">默认文章分类 (仅 post 生效)</th>
            <td>
              <select name="seo_auto_default_category">
                <?php foreach ($categories as $cat) : ?>
                  <option value="<?php echo (int) $cat->term_id; ?>" <?php selected($currentCat, (int) $cat->term_id); ?>>
                    <?php echo esc_html($cat->name); ?> (ID: <?php echo (int) $cat->term_id; ?>)
                  </option>
                <?php endforeach; ?>
              </select>
            </td>
          </tr>
          <tr>
            <th scope="row">文章/Elementor 模板</th>
            <td>
              <select name="seo_auto_post_template">
                <option value="default" <?php selected($currentTpl, 'default'); ?>>默认模板 (推荐，自动走 Elementor Theme Builder Single Post)</option>
                <option value="elementor_header_footer" <?php selected($currentTpl, 'elementor_header_footer'); ?>>Elementor 全宽 (elementor_header_footer)</option>
                <?php foreach ($templates as $tplFile => $tplName) : ?>
                  <option value="<?php echo esc_attr($tplFile); ?>" <?php selected($currentTpl, $tplFile); ?>>
                    <?php echo esc_html($tplName . ' (' . $tplFile . ')'); ?>
                  </option>
                <?php endforeach; ?>
              </select>
              <p class="description">路径前缀（如 <code>/blog/%postname%/</code>）请在 WP 后台 <strong>设置 → 固定链接</strong> 中统一设置。</p>
            </td>
          </tr>
          <tr>
            <th scope="row">Elementor 自动居中排版</th>
            <td>
              <label>
                <input type="checkbox" name="seo_auto_elementor_mode" value="1" <?php checked($elementorMode); ?> />
                自动封装为 Elementor Boxed 居中模块（<?php echo $hasElementor ? '✅ 已检测到 Elementor ' . esc_html(ELEMENTOR_VERSION) : '未检测到 Elementor，将自动跳过'; ?>）
              </label>
              <p class="description">开启后发文瞬间自动生成 Elementor 居中布局并编译 CSS，无需再手动点击“使用 Elementor 编辑”后保存！</p>
            </td>
          </tr>
          <tr>
            <th scope="row">手动发文回调中控台（可选，默认关闭）</th>
            <td>
              <label style="display:block;margin-bottom:8px;">
                <input type="checkbox" name="seo_auto_hub_enabled" value="1" <?php checked($hubEnabled); ?> />
                <strong>启用：在 WP 后台手动发布文章时，通知 SEO Matrix 中控台</strong>（取消勾选即彻底屏蔽此回调）
              </label>
              <div style="margin-bottom:6px;">
                <small><strong>① 中控台地址：</strong></small><br />
                <input type="url" name="seo_auto_hub_url" autocomplete="off" class="regular-text code" placeholder="https://你的中控台域名" value="<?php echo esc_attr($hubUrl); ?>" />
              </div>
              <div style="margin-bottom:6px;">
                <small><strong>② 站点 ID（与中控台 Tab 1 的站点 ID 一致）：</strong></small><br />
                <input type="text" name="seo_auto_hub_site_id" autocomplete="off" class="regular-text code" placeholder="例如 guoyusteelstructure" value="<?php echo esc_attr($hubSiteId); ?>" />
              </div>
              <div>
                <small><strong>③ 中控台 API_BEARER_TOKEN（来自服务器 .env，非上方 WP Token）：</strong></small><br />
                <input type="text" name="seo_auto_hub_token" autocomplete="off" data-lpignore="true" class="regular-text code" placeholder="留空即不启用" value="<?php echo esc_attr($hubToken); ?>" />
              </div>
              <p class="description">此功能<strong>仅影响你在 WP 后台手动写的文章</strong>；至于触发哪些动作（外链 / 裂变 / 内链），均可在中控台 <strong>Tab 5 → 单站自治策略</strong> 里按站点逐项勾选开关。</p>
            </td>
          </tr>
        </table>
        <p><button type="submit" class="button button-primary">💾 保存发布设置</button></p>
      </form>
    </div>
    <?php
}

/**
 * Notify SEO Matrix Hub asynchronously when an editor manually publishes a post in WordPress.
 */
add_action('transition_post_status', function ($new_status, $old_status, $post) {
    if (get_option(SEO_AUTO_OPT_HUB_ENABLED, '0') !== '1') {
        return;
    }
    if ($new_status !== 'publish' || $old_status === 'publish') {
        return;
    }
    if (!empty($GLOBALS['seo_auto_ingesting'])) {
        return;
    }
    if (!($post instanceof WP_Post) || wp_is_post_revision($post->ID) || wp_is_post_autosave($post->ID)) {
        return;
    }
    $targetType = (string) get_option(SEO_AUTO_OPT_POST_TYPE, 'post');
    if ($post->post_type !== $targetType && $post->post_type !== 'post') {
        return;
    }
    $hubUrl    = rtrim((string) get_option(SEO_AUTO_OPT_HUB_URL, ''), '/');
    $hubSiteId = (string) get_option(SEO_AUTO_OPT_HUB_SITE_ID, '');
    $hubToken  = (string) get_option(SEO_AUTO_OPT_HUB_TOKEN, '');
    if ($hubUrl === '' || $hubSiteId === '' || $hubToken === '') {
        return;
    }

    $tagObjs = wp_get_post_tags($post->ID, ['fields' => 'names']);
    $excerpt = $post->post_excerpt ?: wp_trim_words(wp_strip_all_tags($post->post_content), 35, '...');

    wp_remote_post($hubUrl . '/api/autonomous/wp-published', [
        'timeout'  => 5,
        'blocking' => false,
        'headers'  => [
            'Authorization' => 'Bearer ' . $hubToken,
            'Content-Type'  => 'application/json',
        ],
        'body'     => wp_json_encode([
            'site_id'      => $hubSiteId,
            'title'        => $post->post_title,
            'url'          => get_permalink($post->ID),
            'slug'         => $post->post_name,
            'excerpt'      => $excerpt,
            'content_html' => mb_substr($post->post_content, 0, 8000),
            'tags'         => is_array($tagObjs) ? $tagObjs : [],
        ]),
    ]);
}, 20, 3);
