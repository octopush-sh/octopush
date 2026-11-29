// Project templates (#1320, slice D of #1310): the wire types of the four
// bundled starting points (`src-tauri/src/project_template.rs`). A card says
// how a template ends and whether its toolchain is on this Mac; it carries no
// brief and no recipe. Creating a project from one sends only the template's
// id and the user's words (`TemplateChoice`): the backend writes the brief
// and keeps the recipe, which "Open it" offers only once the built tree runs
// it that way.

/** What the result card does after the user's yes. */
export type PreviewKind = "page" | "server" | "output";

/** The icon keys a template may name (mapped to `lucide-react` icons by the gallery). */
export type TemplateIcon = "panel-top" | "square-terminal" | "server" | "table";

/** One way to build a template, as a ticket needs it. */
export interface TemplateVariantCard {
  /** Programs it needs (`node`, `go`, `cargo`); empty means always available. */
  needs: string[];
  /** Every program it needs answered its version probe. */
  ready: boolean;
  previewKind: PreviewKind;
}

/** A template as `list_project_templates` returns it. */
export interface ProjectTemplateCard {
  id: string;
  name: string;
  /** How it ends, after "ends with": `a page you can open`. */
  endsWith: string;
  /** The placeholder question: `What is the page for?`. */
  question: string;
  /** Used when the prompt is empty: `a neighbourhood bakery`. */
  sampleSubject: string;
  icon: TemplateIcon;
  variants: TemplateVariantCard[];
  /** A variant is ready, so the template can be chosen. */
  ready: boolean;
  /** What it needs when none is ready: `needs Node.js`. */
  needsLine: string | null;
}

/** What `create_project` takes with a template: its id and the user's words. */
export interface TemplateChoice {
  id: string;
  subject: string;
}

/** The prompt's placeholder once a template is chosen: its question, then
 *  the sample subject it uses when the prompt is empty, so nothing is hidden. */
export function templatePlaceholder(card: ProjectTemplateCard): string {
  return `${card.question} e.g. ${card.sampleSubject}`;
}

/** The chip above the prompt: `template · landing page`. */
export function templateChip(card: ProjectTemplateCard): string {
  return `template · ${card.name.toLowerCase()}`;
}

/** A ticket's second line: how it ends, or what it needs when this Mac
 *  can't build it. */
export function ticketLine(card: ProjectTemplateCard): string {
  return card.ready ? `ends with ${card.endsWith}` : (card.needsLine ?? "not available on this Mac");
}

/** A ticket's tooltip. A missing toolchain says what is missing. */
export function ticketTitle(card: ProjectTemplateCard): string {
  if (card.ready) return `Start from the ${card.name} template: it ends with ${card.endsWith}`;
  const needs = card.needsLine ? card.needsLine.charAt(0).toUpperCase() + card.needsLine.slice(1) : "Needs a toolchain";
  const one = card.variants.length === 1 && card.variants[0].needs.length === 1;
  return `${needs}, ${one ? "which isn't installed" : "and none of them is installed"}`;
}

/** The project name a template's project is derived from: its name, then
 *  the user's words or the sample subject. */
export function templateNameSeed(card: ProjectTemplateCard, prompt: string): string {
  return `${card.name} ${prompt.trim() || card.sampleSubject}`;
}
