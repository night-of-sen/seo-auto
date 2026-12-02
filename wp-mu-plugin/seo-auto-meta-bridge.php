<?php
/**
 * Plugin Name: SEO Auto Meta Bridge (MU-Plugin)
 * Description: Safely exposes Yoast SEO and Rank Math meta fields to the WordPress REST API for authenticated editors/admins.
 * Version: 1.0.0
 *
 * Installation:
 * Copy this file into wp-content/mu-plugins/seo-auto-meta-bridge.php on your WordPress site.
 */

if (!defined('ABSPATH')) {
    exit;
}

add_action('init', function () {
    $meta_keys = [
        // Yoast SEO
        '_yoast_wpseo_title',
        '_yoast_wpseo_metadesc',
        '_yoast_wpseo_focuskw',
        // Rank Math
        'rank_math_title',
        'rank_math_description',
        'rank_math_focus_keyword',
    ];

    foreach ($meta_keys as $key) {
        register_post_meta('post', $key, [
            'show_in_rest'      => true,
            'single'            => true,
            'type'              => 'string',
            'sanitize_callback' => 'sanitize_text_field',
            'auth_callback'     => function () {
                return current_user_can('edit_posts');
            },
        ]);
    }
});
