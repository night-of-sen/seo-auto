<?php
/**
 * SEO Auto Static Site Receiver (Zero-VPS / Zero-Database Drop-In for Hostinger Shared Hosting)
 *
 * Installation (1-minute setup):
 * 1. Change SEO_INGEST_TOKEN below to a strong random secret.
 * 2. Upload this single file into your Hostinger public_html/ directory (e.g. https://yourdomain.com/seo-ingest.php).
 * 3. In SEO Matrix Console, set Webhook URL to https://yourdomain.com/seo-ingest.php and paste the same Bearer Token.
 *
 * What it automatically generates:
 * - Pure static HTML pages:  public_html/guides/<slug>/index.html
 * - Guide directory page:    public_html/guides/index.html
 * - Guides Sitemap:          public_html/sitemap-guides.xml
 */

define('SEO_INGEST_TOKEN', 'CHANGE_ME_TO_A_STRONG_SECRET_TOKEN');
define('GUIDES_DIR_NAME', 'guides');

header('Content-Type: application/json; charset=utf-8');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method Not Allowed. Send POST with Bearer token.']);
    exit;
}

if (SEO_INGEST_TOKEN === 'CHANGE_ME_TO_A_STRONG_SECRET_TOKEN' || SEO_INGEST_TOKEN === '') {
    http_response_code(500);
    echo json_encode(['error' => 'Please edit SEO_INGEST_TOKEN inside seo-ingest.php first.']);
    exit;
}

$auth = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
if (stripos($auth, 'Bearer ') !== 0 || !hash_equals(SEO_INGEST_TOKEN, trim(substr($auth, 7)))) {
    http_response_code(401);
    echo json_encode(['error' => 'Unauthorized: invalid Bearer token']);
    exit;
}

$raw = file_get_contents('php://input');
$data = json_decode($raw, true);
if (!is_array($data) || empty($data['title']) || empty($data['content_html'])) {
    http_response_code(400);
    echo json_encode(['error' => 'title and content_html are required']);
    exit;
}

$title       = (string) $data['title'];
$slug        = preg_replace('/[^a-z0-9-]+/', '-', strtolower((string) ($data['slug'] ?? $title)));
$slug        = trim($slug, '-') ?: ('post-' . time());
$status      = (string) ($data['status'] ?? 'publish');
$metaTitle   = (string) ($data['meta_title'] ?? $title);
$metaDesc    = (string) ($data['meta_description'] ?? '');
$contentHtml = (string) $data['content_html'];
$publishedAt = (string) ($data['published_at'] ?? gmdate('c'));
$imgUrl      = is_array($data['featured_image'] ?? null) ? (string) ($data['featured_image']['url'] ?? '') : '';
$imgAlt      = is_array($data['featured_image'] ?? null) ? (string) ($data['featured_image']['alt'] ?? $title) : $title;

$scheme   = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https' : 'http';
$host     = $_SERVER['HTTP_HOST'] ?? 'localhost';
$baseUrl  = $scheme . '://' . $host;
$postUrl  = $baseUrl . '/' . GUIDES_DIR_NAME . '/' . $slug . '/';

$rootDir   = __DIR__;
$guidesDir = $rootDir . '/' . GUIDES_DIR_NAME;
$postDir   = $guidesDir . '/' . $slug;
$indexFile = $guidesDir . '/_index.json';

if (!is_dir($postDir) && !mkdir($postDir, 0755, true)) {
    http_response_code(500);
    echo json_encode(['error' => 'Failed to create directory: ' . $postDir]);
    exit;
}

$esc = function ($s) {
    return htmlspecialchars((string) $s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
};

$ogImgTag = $imgUrl ? '<meta property="og:image" content="' . $esc($imgUrl) . '" />' : '';
$heroImg  = $imgUrl ? '<figure class="hero"><img src="' . $esc($imgUrl) . '" alt="' . $esc($imgAlt) . '" loading="eager" /></figure>' : '';

$pageHtml = <<<HTML
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{$esc($metaTitle)}</title>
  <meta name="description" content="{$esc($metaDesc)}" />
  <link rel="canonical" href="{$esc($postUrl)}" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="{$esc($metaTitle)}" />
  <meta property="og:description" content="{$esc($metaDesc)}" />
  <meta property="og:url" content="{$esc($postUrl)}" />
  {$ogImgTag}
  <style>
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1e293b;background:#f8fafc;line-height:1.75}
    .wrap{max-width:860px;margin:0 auto;padding:36px 20px;background:#fff;min-height:100vh;box-shadow:0 1px 3px rgba(0,0,0,.06)}
    .crumb{font-size:.85rem;color:#64748b;margin-bottom:16px}
    .crumb a{color:#2563eb;text-decoration:none}
    h1{font-size:2rem;line-height:1.25;margin:0 0 12px;color:#0f172a}
    .meta{font-size:.85rem;color:#64748b;margin-bottom:24px}
    .hero{margin:0 0 24px}.hero img{width:100%;max-height:440px;object-fit:cover;border-radius:10px}
    img{max-width:100%;height:auto}
    table{width:100%;border-collapse:collapse;margin:18px 0;font-size:.92rem}
    th,td{border:1px solid #cbd5e1;padding:10px;text-align:left}
    th{background:#f1f5f9}
  </style>
</head>
<body>
  <article class="wrap">
    <div class="crumb"><a href="/">Home</a> &rsaquo; <a href="/guides/">Guides</a></div>
    <h1>{$esc($title)}</h1>
    <div class="meta">Published: {$esc(substr($publishedAt, 0, 10))}</div>
    {$heroImg}
    {$contentHtml}
  </article>
</body>
</html>
HTML;

file_put_contents($postDir . '/index.html', $pageHtml);

// Maintain JSON index for directory page & sitemap
$entries = file_exists($indexFile) ? (json_decode(file_get_contents($indexFile), true) ?: []) : [];
if ($status === 'publish') {
    $entries[$slug] = [
        'slug'         => $slug,
        'title'        => $title,
        'description'  => $metaDesc,
        'url'          => $postUrl,
        'image'        => $imgUrl,
        'published_at' => $publishedAt,
    ];
} else {
    unset($entries[$slug]);
}
file_put_contents($indexFile, json_encode($entries, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));

// Rebuild /guides/index.html
$sorted = array_values($entries);
usort($sorted, function ($a, $b) {
    return strcmp($b['published_at'], $a['published_at']);
});

$cards = '';
foreach ($sorted as $item) {
    $cards .= '<div class="card"><h2><a href="' . $esc($item['url']) . '">' . $esc($item['title']) . '</a></h2>'
        . '<p>' . $esc($item['description']) . '</p>'
        . '<small>' . $esc(substr($item['published_at'], 0, 10)) . '</small></div>';
}

$dirHtml = <<<HTML
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Guides | {$esc($host)}</title>
  <style>
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f8fafc;color:#0f172a}
    .wrap{max-width:920px;margin:0 auto;padding:36px 20px}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px 20px;margin-bottom:14px}
    .card h2{margin:0 0 8px;font-size:1.2rem}.card a{color:#1d4ed8;text-decoration:none}
    .card p{margin:0 0 8px;color:#475569;font-size:.94rem}.card small{color:#94a3b8}
  </style>
</head>
<body>
  <main class="wrap">
    <h1>Guides &amp; Resources</h1>
    {$cards}
  </main>
</body>
</html>
HTML;
file_put_contents($guidesDir . '/index.html', $dirHtml);

// Rebuild /sitemap-guides.xml
$xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n";
$xml .= "  <url><loc>" . $esc($baseUrl . '/' . GUIDES_DIR_NAME . '/') . "</loc></url>\n";
foreach ($sorted as $item) {
    $xml .= "  <url><loc>" . $esc($item['url']) . "</loc><lastmod>" . $esc(substr($item['published_at'], 0, 10)) . "</lastmod></url>\n";
}
$xml .= "</urlset>\n";
file_put_contents($rootDir . '/sitemap-guides.xml', $xml);

echo json_encode([
    'id'     => $slug,
    'url'    => $postUrl,
    'status' => $status,
]);
