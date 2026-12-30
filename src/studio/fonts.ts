// The website's fonts, built into app.js. The page's security policy blocks
// every font request, so nothing is fetched and the policy stays as it is.
import headLatin from "@fontsource/host-grotesk/files/host-grotesk-latin-600-normal.woff2";
import headLatinExt from "@fontsource/host-grotesk/files/host-grotesk-latin-ext-600-normal.woff2";
import uiLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2";
import uiLatinExt from "@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2";

const LATIN =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const LATIN_EXT =
  "U+0100-0130, U+0132-0151, U+0154-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF";

/** Adds the fonts. A font that fails to load leaves the system font in place. */
export async function loadFonts() {
  const faces = [
    new FontFace("Host Grotesk", headLatin, { weight: "600", unicodeRange: LATIN }),
    new FontFace("Host Grotesk", headLatinExt, { weight: "600", unicodeRange: LATIN_EXT }),
    new FontFace("Inter", uiLatin, { weight: "100 900", unicodeRange: LATIN }),
    new FontFace("Inter", uiLatinExt, { weight: "100 900", unicodeRange: LATIN_EXT }),
  ];
  for (const face of faces) document.fonts.add(face);
  await Promise.allSettled(faces.map((face) => face.load()));
}
