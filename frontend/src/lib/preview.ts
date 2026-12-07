export interface ProjectFile {
  path: string;
  content: string;
}

const normalize = (p: string) => p.trim().replace(/^\.?\//, '');

/**
 * Build a self-contained HTML document for iframe `srcdoc`:
 * inline local CSS/JS referenced by index.html and swap `uploads/...` paths for stored image data URIs.
 */
export function buildSrcDoc(files: ProjectFile[]): string {
  const map = new Map(files.map((f) => [normalize(f.path), f.content]));
  let html = map.get('index.html');
  if (!html) return '';

  html = html.replace(/<link\b[^>]*?\bhref=["']([^"']+\.css)["'][^>]*>/gi, (match, href: string) => {
    const css = map.get(normalize(href));
    return css === undefined ? match : `<style data-file="${normalize(href)}">\n${css}\n</style>`;
  });

  html = html.replace(
    /<script\b([^>]*?)\bsrc=["']([^"']+\.js)["']([^>]*)>\s*<\/script>/gi,
    (match, before: string, src: string, after: string) => {
      const js = map.get(normalize(src));
      if (js === undefined) return match;
      const safe = js.replace(/<\/script/gi, '<\\/script');
      return `<script${before}${after} data-file="${normalize(src)}">\n${safe}\n</script>`;
    },
  );

  return html.replace(/(?:\.\/|\/)?(uploads\/[A-Za-z0-9_.-]+)/g, (match, path: string) => map.get(path) ?? match);
}
