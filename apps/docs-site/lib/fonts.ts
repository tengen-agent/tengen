import "@fontsource-variable/noto-serif-sc";

// Self-hosted variable Noto Serif SC avoids fetching 100+ CJK woff2 slices from
// fonts.gstatic.com during uncached CI/Turbopack builds.
export const DISPLAY_SERIF_FONT_FAMILY = "Noto Serif SC Variable";
