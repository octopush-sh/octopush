// The third-party assets the app bundles, with the notices their licenses ask
// us to make available (Settings › About › Acknowledgements, #1403). The
// license text is the vendored file itself, inlined at build time through
// `?raw`, so what the pane shows can't drift from what sits beside the fonts.
import spectralLicense from "../assets/fonts/OFL.txt?raw";
import frauncesLicense from "../assets/fonts/OFL-Fraunces.txt?raw";
import jetbrainsMonoLicense from "../assets/fonts/OFL-JetBrainsMono.txt?raw";

export interface Acknowledgement {
  /** The family's name, as styles.css declares it. */
  name: string;
  /** What the app uses it for, in a few words. */
  use: string;
  /** The license's SPDX id. */
  license: string;
  /** The vendored license file, verbatim. */
  text: string;
}

/** A license file's copyright notice: everything before its first blank line. */
export function copyrightNotice(text: string): string {
  return text.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/)[0].trim();
}

export const BUNDLED_FONTS: readonly Acknowledgement[] = [
  { name: "Spectral", use: "Headlines", license: "OFL-1.1", text: spectralLicense },
  { name: "JetBrains Mono", use: "Data and code", license: "OFL-1.1", text: jetbrainsMonoLicense },
  { name: "Fraunces", use: "The wordmark", license: "OFL-1.1", text: frauncesLicense },
];
