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
