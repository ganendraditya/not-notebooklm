# Visual Design Direction & Guidelines: Not-NotebookLM

> Official brand, UI/UX, and visual design specification for Not-NotebookLM.  
> Used in tandem with the `antislop` filter to provide clear direction, personality, and aesthetic discipline.

**Dial: ENERGY 2 / RHYTHM 2 / MOTION 1**

---

## 1. Product Identity & Soul

- **Core Purpose**: A high-rigor, distraction-free academic research assistant and comparative paper synthesis workspace.
- **Personality**: Empirical, serious, disciplined, trustworthy, and calm. The tool feels like an elite research lab workstation, not a flashy consumer novelty app.
- **Visual Aesthetic**: Tailored dark/light mode canvas inspired by modern scientific workstations and NotebookLM: clean division of workspace panes, crisp typography, subtle borders, high information density, and zero superficial clutter.

---

## 2. Layout Structure & Workspace Panes (Rhythm 2)

The application uses a functional, predictable three-pane layout designed for prolonged research focus:
1. **Left Navigation Sidebar (260px)**:
   - Houses workspace navigation (New Chat, Search, Library, Settings) and recent session history.
   - Footer strictly reserved for subtle app versioning and settings gear.
2. **Central Chat & Synthesis Stage (Flexible / Main Stage)**:
   - Conversation stream with clear separation between user prompts and synthesized academic responses.
   - Tabular comparisons, structured Markdown formatting, and interactive inline citation chips (`[Doc X, p. Y]`).
3. **Right Context & Document Inspector Pane (420–460px)**:
   - Split view between workspace source documents catalog and the authentic PDF canvas / Markdown reader.
   - Physical PDF reader with bounding box highlights matching citations from the chat.

---

## 3. Color Palette & Semantic Tokens (WCAG AA Compliant)

All UI surfaces strictly derive from CSS variable semantic tokens defined in `globals.css`:

### Dark Mode (Primary Research Environment)
- **App Canvas Background (`--app-bg`)**: `#212121`
- **Sidebar Surface (`--app-sidebar`)**: `#171717`
- **Inspector / Cards Surface (`--app-surface`, `--app-card`)**: `#1e1f20` / `#28292c`
- **Card Hover State (`--app-card-hover`)**: `#333438`
- **Input Surface (`--app-input-surface`)**: `#141415`
- **Subtle Borders (`--app-border`)**: `rgba(255, 255, 255, 0.10)`
- **Emphasized Borders (`--app-border-strong`)**: `rgba(255, 255, 255, 0.15)`
- **Dividers (`--app-divider`)**: `rgba(255, 255, 255, 0.05)`
- **Primary Text (`--app-text`)**: `#ffffff` (High contrast, crisp legibility)
- **Muted Text (`--app-text-muted`)**: `#9ca3af`
- **Dim / Metadata Text (`--app-text-dim`)**: `#6b7280`

### Light Mode
- **Canvas Background (`--app-bg`)**: `#f9f9fb`
- **Sidebar Surface (`--app-sidebar`)**: `#f3f3f6`
- **Surface / Cards (`--app-surface`)**: `#ffffff`
- **Card Hover State (`--app-card-hover`)**: `#f1f2f5`
- **Borders (`--app-border`)**: `rgba(0, 0, 0, 0.08)`
- **Primary Text (`--app-text`)**: `#09090b`
- **Muted Text (`--app-text-muted`)**: `#3f3f46`

### Functional Accent Colors (Energy 2)
- **Interactive Blue (`#2563eb` / `#3b82f6`)**: Primary action buttons, active tab indicators, and interactive citation chips.
- **Open Access / Verified Emerald (`#10b981`)**: Verified peer-reviewed publication badges and OA availability tags.
- **Citation / Bibliography Amber (`#f59e0b`)**: RIS / BibTeX indicators, paywalled/abstract-only badges.
- **Destructive Rose (`#ef4444`)**: Delete conversation, purge sources, and irreversible alerts.

---

## 4. Typography & Data Presentation

- **Sans-Serif (Body & Headers)**: `Plus Jakarta Sans`, system-ui, sans-serif.
  - Used for conversation copy, section headings, buttons, and metadata.
  - Clean geometry, open counters, and high legibility at micro sizes (11px–13px).
- **Monospace (Data & Technical Elements)**: `JetBrains Mono`, monospace.
  - Reserved strictly for DOIs, citations chips (`[Doc 1, p. 3]`), token counts, table numerical values, and code snippets.
  - **FORBIDDEN**: Large decorative monospace headings or uppercase monospace marketing slogans.

---

## 5. Micro-Interactions & Animation (Motion 1)

- Transitions must be brief, functional, and purposeful (150ms to 200ms duration with `ease-out`).
- Allowed: Subtle modal backdrop blur fade-in, smooth sidebar width toggle, dropdown popover scale (95% -> 100%), and button background hover shift.
- **FORBIDDEN**: Bouncy spring physics, persistent pulsing glows, decorative continuous rotations, or layout shifts that delay user interactions.
- **Layout Stability Invariant (Zero Cumulative Layout Shift / No Button Jumping)**: Interactive buttons (especially async action buttons like "Test Connection", "Save", "Check") MUST maintain fixed dimensions (fixed width/min-width, fixed height) and never change size, warp, or jump when entering loading, active, or feedback states. Diagnostic output messages must be rendered in dedicated, pre-allocated containers below or beside the button, never causing the button itself to stretch or displace neighboring elements.

---

## 6. Antislop Quality Directives for Not-NotebookLM

When implementing or editing UI components:
1. **No Cosmetic Capsules**: Never place pill badges ("AI Powered", "Next-Gen", "Beta", "Smart") above headlines or cards unless they perform an authentic interactive function (e.g. format filter or active badge).
2. **No Button Arrow Slop**: Do not attach decorative `→` or `↗` icons to every action button.
3. **No Decorative Gradients**: Text and cards must never use rainbow or gradient text clipping (`bg-gradient-to-r from-purple to-pink bg-clip-text`).
4. **Honest Copywriting**: State system actions plainly ("Uploading paper", "Extracting citations", "Searching Europe PMC") without synthetic hype words ("revolutionary", "synergy", "supercharge").
5. **Interactive Citation Anchors**: Every reference chip (`[1]`, `[Doc 2]`) must link directly to the physical document inspector with jump-to-highlight capability.

## 7. System Configuration (`/admin`, #103)

- Identity: **System configuration** is separate from the workspace's **Settings** modal. This is a configuration workbench, not a monitoring dashboard.
- Reading: configuration forms for researchers who bring their own providers, using the scientific-workstation language, ENERGY 2 / RHYTHM 2 / MOTION 1.
- Hierarchy: lead with **Your providers**, a list of configured connections rather than a built-in provider catalog. Opening one shows only that provider's connection details and models. Adding a provider is a list-level action; adding a model belongs inside the named provider. There is no separate answer-default selector: new chats remember the last selected available provider/model pair, falling back to the first enabled configured model. Quick-task, backup, and sampling settings appear together below the provider list. Empty configurations lead with Add provider.
- Composition: four flat navigation destinations and a bounded form column on desktop; the same four choices in a labeled selector on narrow screens. There are no General/Advanced category labels. The selected destination uses only a neutral background and text color, with regular text weight and no colored stripe. Forms stack at small widths, while medium widths retain two-column field groups where readable.
- Typography: retain Plus Jakarta Sans for application continuity; monospace is limited to endpoint and model identifiers so exact technical values remain distinguishable.
- Color: retain the semantic canvas/surface/text tokens. Scoped opaque border, selection, and muted-text tokens provide verifiable boundaries and contrast in both themes. Blue marks available save/add actions and keyboard focus, not ordinary navigation. Disabled primary actions use a neutral surface; amber and rose identify warnings and destructive/error states, always with text.
- Spacing: 16–24px field/panel spacing groups related settings; larger separation distinguishes independent tasks. Each editable form contains one save boundary, including supporting-task routing, file storage, embeddings, and reranking. Provider list rows show the saved name, protocol, and endpoint without nesting model-management forms. Provider detail uses a flat connection summary followed by its model list. Model identity uses the field scale, not headline-sized type. Model visibility stays direct, with rename/removal in a labeled action menu.
- Navigation: the provider row chevron indicates entry into a detail view; the back arrow returns to the provider list and restores focus to the originating row. Leaving an unsaved model form requires Stay or Discard. Visiting a provider never changes global routing or writes configuration.
- Motion: brief background hover transitions only. Async test/save output has reserved space integrated with the action area rather than blank standalone panels; Save controls retain their dimensions during requests. The connection editor scrolls its body without displacing the completion footer.
- Honesty: no static port badge, preview-state toolbar, inferred green health, or synthetic values in application forms. User-created connection names remain unchanged even if they contain provider branding.
- Theme: follow the existing workspace theme preference rather than forcing a new admin-specific default or duplicate theme setting.
- Provider neutrality: new connections start with an empty custom endpoint, not a preferred gateway. Optional presets only assist entry; no test or configuration write runs on selection. Existing user-created names are not rewritten.
- Persistence: the ordinary local-file destination is secondary, expandable context after the form. Unknown persistence, runtime-only changes, and remaining local-credential warnings precede the controls and remain explicit.
- Form flow: service choice, dependent fields, optional testing, operational consequences, and the local save footer. Consequence notices never split a provider selector from its model fields. Clean forms do not repeat a no-changes message; draft and save feedback remain local to the relevant action area.
- Read-only hierarchy: Configuration source uses a compact definition list, with inline restart guidance and metadata for the active vault when available.
- Type scale: page titles are 22–26px/600, section headings 16px/600, model values 14px/500, and navigation 13px/400. This differentiates page, task, and field without changing text weight to indicate selection.

## 8. Composer Control Hierarchy

- Model selection and Send/Stop stay directly visible beside the prompt; attachment remains on the left. Filter and Sources are secondary composer actions, disclosed through an action menu when space is limited, with active-filter state still visible.
- Selected model names occupy one line with a bounded, content-sized trigger. Visual truncation never changes the stored name or model ID; the opened picker exposes both in full, including on touch devices.
- Interaction patterns follow their purpose: the model popover contains search and selection; the overflow menu contains actions; the filter dialog contains its form. Keyboard focus, Escape dismissal, and focus return follow those patterns.
- Width caps and breakpoints depend on actual composer space and tested content, not character counts or a claimed universal pixel standard. Existing type, neutral semantic colors, and compact pill controls keep the prompt as the primary focus.
- Provider headings show names without model counts. The picker footer contains only the new-tab System configuration link; model availability still loads through the workspace lifecycle, without a manual refresh control.
- Initial selection uses browser-local recent choice plus the current enabled catalog, never an invented provider/model. Existing conversations retain their saved bindings. Availability reloads on window focus after configuration; loading, failed loading, and genuinely empty catalogs have distinct messages. Sending without an available model or an existing chat binding retains the prompt and offers System configuration.
- Reference patterns: [Carbon overflow content](https://www.carbondesignsystem.com/building-blocks/core/patterns/overflow-content), [Carbon menus](https://www.carbondesignsystem.com/building-blocks/core/components/menu), and [WAI-ARIA menu buttons](https://www.w3.org/WAI/ARIA/apg/patterns/menu-button/).
