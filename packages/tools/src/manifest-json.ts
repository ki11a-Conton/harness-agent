/** npm accepts a leading UTF-8 BOM in package.json. */
export function parseManifestJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/u, ""));
}
