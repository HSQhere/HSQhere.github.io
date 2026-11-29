/**
 * rehype-responsive-markdown-images
 *
 * Runs inside Astro's markdown pipeline (user rehype plugins run BEFORE the
 * built-in `rehypeImages`, which later serializes every remaining property
 * into `__ASTRO_IMAGE_` and feeds it to `getImage()`). That means any
 * properties we attach to a local `<img>` element here are passed verbatim
 * to `getImage()`, so we can opt Markdown body images into Astro's native
 * responsive candidates without touching any component.
 *
 * - Raster static images (jpg/jpeg/png/webp): attach `widths` + `sizes`
 *   matching the article layout (prose column = 760px, page gutters ~16px
 *   on <=620px viewports), so Astro emits a real `srcset`/`sizes`.
 *   `getSrcSet()` clamps candidates to the original image width, so small
 *   images simply collapse to their natural size — no upscaling.
 * - Animated GIFs: pin `format: "gif"`. Astro's Sharp service uses
 *   `pages: -1`, so the full animation is re-encoded as a real GIF (never
 *   a single-frame WebP) and stays a plain hashed `/_astro/*.gif` URL that
 *   works in dev and in the static build. We deliberately skip `widths`
 *   for GIFs: multi-frame candidates would duplicate large files for
 *   little gain, and the browser can still scale them via CSS.
 * - SVGs and remote images are left untouched (no dimensions available).
 */

const RESPONSIVE_WIDTHS = [480, 760, 1200, 1600];
const RESPONSIVE_SIZES = '(max-width: 620px) calc(100vw - 32px), 760px';

const RASTER_STATIC_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function isLocalPath(src) {
	if (typeof src !== 'string' || src.length === 0) return false;
	// Absolute site-root or remote URLs are not handled here.
	if (src.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(src)) return false;
	return true;
}

function extensionOf(src) {
	const clean = src.split('#')[0].split('?')[0];
	const last = clean.split('/').pop() ?? '';
	const dot = last.lastIndexOf('.');
	if (dot <= 0) return '';
	return last.slice(dot).toLowerCase();
}

export default function rehypeResponsiveMarkdownImages() {
	return (tree) => {
		const visit = (node) => {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) {
				for (const child of node) visit(child);
				return;
			}
			if (node.type === 'element' && node.tagName === 'img') {
				const src = node.properties?.src;
				if (isLocalPath(src)) {
					const ext = extensionOf(src);
					if (ext === '.gif') {
						node.properties.format = 'gif';
					} else if (RASTER_STATIC_EXTENSIONS.has(ext)) {
						node.properties.widths = [...RESPONSIVE_WIDTHS];
						node.properties.sizes = RESPONSIVE_SIZES;
					}
				}
			}
			if (Array.isArray(node.children)) {
				for (const child of node.children) visit(child);
			}
		};
		visit(tree);
	};
}
