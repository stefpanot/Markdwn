<script lang="ts">
  import { convertFileSrc } from "@tauri-apps/api/core";
  import { resolveAsset } from "$lib/api";
  import { renderMermaidBlocks } from "$lib/mermaid";
  import { app } from "$lib/state.svelte";

  interface Props {
    /** "read" élargit la mesure et passe le corps en serif. */
    variant?: "split" | "read";
    onScrollLine?: (line: number) => void;
    /** Tous les clics sur un lien remontent ici : c'est la page qui décide
        d'ouvrir un document, de sauter à une ancre ou de sortir vers le
        navigateur. */
    onLink?: (href: string) => void;
  }
  let { variant = "split", onScrollLine, onLink }: Props = $props();

  let scroller: HTMLDivElement;

  const html = $derived(app.rendered?.html ?? "");

  function markers(): HTMLElement[] {
    return Array.from(scroller?.querySelectorAll<HTMLElement>(".srcmap") ?? []);
  }

  function report() {
    if (!onScrollLine || !scroller) return;
    const top = scroller.getBoundingClientRect().top;
    let line = 1;
    for (const m of markers()) {
      // Le dernier marqueur encore au-dessus du haut de la zone visible.
      if (m.getBoundingClientRect().top - top > 2) break;
      line = Number(m.dataset.line) || line;
    }
    onScrollLine(line);
  }

  /* Première mesure à l'affichage : sans scroll initial, aucun événement ne
     viendrait synchroniser le plan (mode Lecture) — on reporte une frame pour
     laisser la mise en page se poser. */
  $effect(() => {
    void html;
    const id = requestAnimationFrame(() => report());
    return () => cancelAnimationFrame(id);
  });

  function onClick(e: MouseEvent) {
    const anchor = (e.target as HTMLElement | null)?.closest("a");
    const href = anchor?.getAttribute("href");
    if (!href) return;
    // Aucun lien ne doit naviguer la webview : elle n'a nulle part où aller.
    e.preventDefault();
    onLink?.(href);
  }

  /* Délégation attachée impérativement : le HTML de l'aperçu est régénéré à
     chaque rendu, donc on écoute le conteneur. L'activation clavier d'un lien
     émet un click qui remonte ici, donc rien à ajouter pour le clavier. */
  $effect(() => {
    const host = scroller;
    if (!host) return;
    host.addEventListener("click", onClick);
    return () => host.removeEventListener("click", onClick);
  });

  /* Images relatives : l'origine de la webview (localhost ou tauri://) ne
     connaît pas le dossier du document, donc `assets/logo.svg` serait cassé.
     On résout chaque src en Rust (percent-décodage, `..`, convention « /… »
     relatif au document) puis on le réécrit vers le protocole asset: de Tauri.
     Ça couvre aussi les <img> en HTML brut, que pulldown-cmark laisse passer
     tels quels. Les résolutions sont mémorisées : un rendu débouncé ne
     redemande pas ce qu'on sait déjà. */
  const assetCache = new Map<string, string | null>();

  $effect(() => {
    void html; // dépendance : repatcher après chaque nouveau rendu
    const host = scroller;
    // Document jamais enregistré : pas de dossier de référence, rien à faire.
    const docPath = app.active?.path ?? "";
    if (!host || !docPath) return;
    for (const img of host.querySelectorAll<HTMLImageElement>("img")) {
      const src = img.getAttribute("src") ?? "";
      if (!src) continue;
      const key = `${docPath}${src}`;
      const apply = (abs: string | null) => {
        // L'élément a pu être remplacé par un rendu plus récent entre-temps.
        if (abs && img.isConnected) img.src = convertFileSrc(abs);
      };
      if (assetCache.has(key)) {
        apply(assetCache.get(key) ?? null);
      } else {
        resolveAsset(docPath, src)
          .then((abs) => {
            assetCache.set(key, abs);
            apply(abs);
          })
          .catch(() => {
            /* Hors Tauri (Vite nu) : on laisse le src tel quel. */
          });
      }
    }
  });

  /* Blocs ```mermaid : le rendu Rust les laisse en blocs de code ordinaires
     (langage inconnu de syntect) ; c'est ici qu'ils deviennent des SVG.
     Dépendances : le HTML (repatcher après chaque rendu) ET le thème (la
     palette des diagrammes suit clair/sombre, voir renderMermaidBlocks). */
  $effect(() => {
    const host = scroller;
    const theme = app.theme;
    void html;
    if (!host) return;
    renderMermaidBlocks(host, theme).catch(() => {
      /* Un échec de rendu ne doit jamais casser l'aperçu : le bloc de code
         brut reste affiché tel quel. */
    });
  });

  /** Amène l'ancre en haut de la zone lisible. Retourne false si l'ancre
      n'existe pas dans ce document, pour que l'appelant puisse le dire. */
  export function scrollToAnchor(slug: string): boolean {
    if (!scroller) return false;
    let target: HTMLElement | null = null;
    try {
      target = scroller.querySelector(`#${CSS.escape(slug)}`);
    } catch {
      return false;
    }
    if (!target) return false;
    const delta = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += delta - 12;
    return true;
  }

  /** Défilement synchronisé : interpolation PROPORTIONNELLE entre les
      marqueurs srcmap qui encadrent la ligne, au lieu de caler le bloc
      précédent en haut de vue. Le rendu étant plus haut ou plus bas que la
      source (titres, tableaux, blocs de code), caler le bloc donnait des
      sauts et un décalage croissant le long du document ; interpoler entre
      le bloc en cours et le suivant garde les deux vues sur la même zone. */
  export function scrollToLine(line: number) {
    if (!scroller) return;
    const ms = markers();
    if (ms.length === 0) {
      scroller.scrollTop = 0;
      return;
    }
    const scrollerTop = scroller.getBoundingClientRect().top;
    // Position du marqueur dans le contenu, indépendante du défilement courant.
    const contentOffset = (m: HTMLElement) =>
      m.getBoundingClientRect().top - scrollerTop + scroller.scrollTop;
    // Premier marqueur dont la ligne DÉPASSE la cible : on interpole entre
    // le précédent (encore au-dessus) et celui-là.
    let i = 0;
    while (i < ms.length && (Number(ms[i].dataset.line) || 1) <= line) i++;
    let target: number;
    if (i === 0) {
      target = 0;
    } else if (i >= ms.length) {
      target = contentOffset(ms[ms.length - 1]);
    } else {
      const a = ms[i - 1];
      const b = ms[i];
      const la = Number(a.dataset.line) || 1;
      const lb = Number(b.dataset.line) || la + 1;
      const frac = lb > la ? Math.min(Math.max((line - la) / (lb - la), 0), 1) : 0;
      target = contentOffset(a) + (contentOffset(b) - contentOffset(a)) * frac;
    }
    const max = Math.max(scroller.scrollHeight - scroller.clientHeight, 0);
    scroller.scrollTop = Math.min(Math.max(target, 0), max);
  }

  /* ---------- surlignage de la sélection de l'éditeur ---------- */
  // Plage mémorisée (non réactive : appliquée à la main après chaque rendu).
  let selFrom = 0;
  let selTo = 0;

  /** Surligne dans l'aperçu les blocs dont la ligne de départ tombe dans la
      sélection de l'éditeur. (0, 0) efface. Réappliqué après chaque rendu,
      donc le HTML régénéré ne fait pas disparaître le surlignage. */
  export function highlightSelection(fromLine: number, toLine: number) {
    selFrom = Math.min(fromLine, toLine);
    selTo = Math.max(fromLine, toLine);
    applyHighlight();
  }

  function applyHighlight() {
    if (!scroller) return;
    for (const m of markers()) {
      // Chaque marqueur précède immédiatement le bloc de premier niveau qu'il
      // ouvre : c'est lui qui porte le surlignage.
      let block = m.nextElementSibling as HTMLElement | null;
      if (!block || block.classList.contains("srcmap")) continue;
      const line = Number(m.dataset.line) || 1;
      const on = selFrom > 0 && selTo > selFrom && line >= selFrom && line <= selTo;
      block.classList.toggle("srcsel", on);
    }
  }

  // Réappliquer après chaque nouveau rendu (le HTML a été remplacé entre-temps).
  $effect(() => {
    void html;
    applyHighlight();
  });
</script>

<div
  class="preview {variant}"
  class:full={variant === "read" && app.readingWidth === "full"}
  bind:this={scroller}
  onscroll={report}
  role="document"
  style:--read-size="{app.readingSize}px"
>
  <!-- Le HTML vient du rendu Rust, pas d'une saisie externe. -->
  <div class="doc">{@html html}</div>
</div>

<style>
  .preview {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--surface-preview);
    user-select: text;
    /* La roulette ne doit jamais enchaîner sur un autre panneau scrollable
       (plan, arborescence) quand l'aperçu est en haut ou en bas de course. */
    overscroll-behavior: contain;
  }
  .preview.read {
    background: transparent;
    display: flex;
    justify-content: center;
  }

  .doc {
    padding: 34px 44px;
    max-width: 660px;
    font-size: 15.5px;
    line-height: 1.72;
    color: var(--syn-text);
    /* Coloration des blocs de code (syntect émet des classes, pas des styles
       en ligne) : les couleurs vivent ici et suivent le thème comme le reste.
       Palette resserrée : indigo pour la structure, terre cuite pour les
       chaînes, sable pour les nombres, neutres pour le reste. */
    --code-comment: var(--syn-punct);
    --code-string: var(--accent-2-fg);
    --code-keyword: var(--accent-fg);
    --code-ident: var(--syn-strong);
    --code-number: #d9b77c;
    --code-type: #b9c0fa;
    --code-invalid: #e06c75;
  }
  :global(:root[data-theme="light"]) .doc {
    --code-number: #8a6a1f;
    --code-type: #5a63d6;
    --code-invalid: #c13e37;
  }
  .read .doc {
    padding: 34px 0 45vh;
    width: 712px;
    max-width: 712px;
    font-family: var(--font-read);
    font-size: var(--read-size);
    line-height: 1.78;
  }
  /* Pleine largeur : les tableaux et blocs de code respirent enfin. La prose
     y gagne des lignes plus longues — c'est le compromis assumé du mode. */
  .read.full {
    justify-content: stretch;
  }
  .read.full .doc {
    width: 100%;
    max-width: none;
    padding: 34px 48px 45vh;
  }

  /* Marqueurs de cartographie source : invisibles, mais mesurables. */
  .doc :global(.srcmap) {
    display: block;
    height: 0;
    overflow: hidden;
  }

  /* Blocs couverts par la sélection de l'éditeur : un halo discret autour du
     bloc (box-shadow, donc sans reflow) pour repérer la zone éditée dans
     l'aperçu. */
  .doc :global(.srcsel) {
    border-radius: 4px;
    background: color-mix(in oklab, var(--accent) 12%, transparent);
    box-shadow: 0 0 0 5px color-mix(in oklab, var(--accent) 12%, transparent);
    transition:
      background 120ms ease,
      box-shadow 120ms ease;
  }

  .doc :global(h1) {
    margin: 0 0 12px;
    font-size: 30px;
    line-height: 1.24;
    font-weight: 650;
    letter-spacing: -0.024em;
    color: var(--fg-bright);
  }
  .read .doc :global(h1) {
    font-family: var(--font-read);
    font-size: 34px;
    line-height: 1.22;
    font-weight: 600;
    letter-spacing: -0.018em;
  }
  .doc :global(h2) {
    margin: 28px 0 12px;
    font-size: 20px;
    line-height: 1.3;
    font-weight: 600;
    letter-spacing: -0.016em;
    color: var(--syn-strong);
  }
  .read .doc :global(h2) {
    font-family: var(--font-read);
    font-size: 23px;
    font-weight: 600;
    letter-spacing: -0.012em;
  }
  .doc :global(h3) {
    margin: 24px 0 10px;
    font-size: 17px;
    font-weight: 600;
    color: var(--syn-strong);
  }
  .doc :global(p) {
    margin: 0 0 22px;
    text-wrap: pretty;
  }
  .doc :global(a) {
    color: var(--accent-fg);
    text-decoration: underline;
    text-decoration-color: color-mix(in oklab, var(--accent-fg) 40%, transparent);
    text-underline-offset: 3px;
  }
  .doc :global(a:hover) {
    text-decoration-color: var(--accent-fg);
  }
  .doc :global(strong) {
    font-weight: 650;
    color: var(--fg-bright);
  }
  .doc :global(del),
  .doc :global(s) {
    color: var(--fg-3);
  }
  /* ==surligné== : une couleur « surligneur » tirée du sable existant, pour
     ne pas introduire d'accent tiers. */
  .doc :global(mark) {
    background: color-mix(in oklab, var(--code-number) 26%, transparent);
    color: var(--fg-bright);
    padding: 0 3px;
    border-radius: 3px;
  }
  .doc :global(ul),
  .doc :global(ol) {
    margin: 0 0 24px;
    padding-left: 22px;
  }
  .doc :global(li) {
    margin-bottom: 7px;
  }
  .doc :global(li::marker) {
    color: var(--accent);
  }
  .doc :global(blockquote) {
    margin: 0 0 26px;
    padding: 2px 0 2px 20px;
    box-shadow: inset 2px 0 0 var(--accent);
    color: var(--fg-2);
  }
  .read .doc :global(blockquote) {
    font-style: italic;
  }
  .doc :global(code) {
    font-family: var(--font-mono);
    font-size: 0.86em;
    padding: 1.5px 5px;
    border-radius: 4px;
    background: var(--accent-2-soft);
    color: var(--accent-2-fg);
  }
  .doc :global(pre) {
    margin: 0 0 26px;
    padding: 13px 15px;
    border-radius: var(--r-xl);
    background: var(--surface-sunken);
    box-shadow: 0 0 0 1px var(--border-strong);
    overflow-x: auto;
    /* Police, taille et interligne posés sur le bloc lui-même : une ligne ne
       descend jamais sous l'interligne de son conteneur, et le pre héritait
       sinon de celui de la prose (1,78 × la taille de lecture en mode
       Lecture) — le code paraissait en double interligne. */
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.62;
  }
  .doc :global(pre code) {
    font-size: inherit;
    line-height: inherit;
    padding: 0;
    background: none;
    color: var(--syn-text);
  }
  /* Scopes syntect (ClassStyle::Spaced) : chaque atome du scope devient une
     classe — `keyword.control.rust` donne class="keyword control rust", donc
     on cible les racines communes. Règles génériques d'abord : la chaîne
     l'emporte sur la ponctuation à spécificité égale. */
  .doc :global(pre code .punctuation) {
    color: var(--code-comment);
  }
  .doc :global(pre code .comment) {
    color: var(--code-comment);
    font-style: italic;
  }
  .doc :global(pre code .string),
  .doc :global(pre code .constant.character) {
    color: var(--code-string);
  }
  .doc :global(pre code .keyword),
  .doc :global(pre code .storage),
  .doc :global(pre code .variable.language),
  .doc :global(pre code .entity.name.tag) {
    color: var(--code-keyword);
  }
  .doc :global(pre code .constant.numeric),
  .doc :global(pre code .constant.language),
  .doc :global(pre code .support.constant),
  .doc :global(pre code .entity.other.attribute-name) {
    color: var(--code-number);
  }
  .doc :global(pre code .entity.name.function),
  .doc :global(pre code .support.function),
  .doc :global(pre code .support.macro) {
    color: var(--code-ident);
  }
  .doc :global(pre code .entity.name.type),
  .doc :global(pre code .support.type),
  .doc :global(pre code .support.class) {
    color: var(--code-type);
  }
  .doc :global(pre code .markup.heading) {
    color: var(--code-keyword);
  }
  .doc :global(pre code .markup.bold) {
    font-weight: 650;
  }
  .doc :global(pre code .markup.italic) {
    font-style: italic;
  }
  .doc :global(pre code .markup.underline.link) {
    color: var(--code-keyword);
  }
  .doc :global(pre code .invalid) {
    color: var(--code-invalid);
  }
  .doc :global(table) {
    width: 100%;
    margin: 0 0 26px;
    border-collapse: collapse;
    border-radius: var(--r-xl);
    overflow: hidden;
    box-shadow: 0 0 0 1px var(--border-strong);
    font-family: var(--font-ui);
    font-size: 14.5px;
  }
  .doc :global(th) {
    padding: 9px 14px;
    text-align: left;
    background: var(--chip);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--fg-2);
  }
  .doc :global(td) {
    padding: 10px 14px;
    border-top: 1px solid var(--border);
  }
  .doc :global(hr) {
    margin: 30px 0;
    border: 0;
    border-top: 1px solid var(--border-strong);
  }
  .doc :global(img) {
    max-width: 100%;
    border-radius: var(--r-md);
  }
  /* Diagrammes Mermaid : viewport recadré, navigation deux axes dans .mnav.
     La hauteur est bornée en JS ; le mode agrandi utilise toute la fenêtre. */
  .doc :global(.mermaid) {
    position: relative;
    margin: 0 0 26px;
    overflow: hidden;
    border-radius: var(--r-md);
    font-family: var(--font-ui);
    font-size: 14.5px;
    outline: none;
    /* Le diagramme n'est pas une zone de scroll du document : la roulette
       doit toujours se transmettre à l'aperçu, même au-dessus du SVG. */
    overscroll-behavior: auto;
  }
  .doc :global(.mermaid:focus-visible) {
    box-shadow: 0 0 0 2px var(--accent-line);
  }
  .doc :global(.mermaid.expanded) {
    position: fixed;
    inset: 20px;
    z-index: 40;
    margin: 0;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-xl);
    background: var(--surface-preview);
    /* En plein écran seulement, la roulette navigue dans le diagramme sans
       faire défiler le document masqué derrière lui. */
    overscroll-behavior: contain;
    /* Le halo opaque masque le document sans ajouter un second élément au DOM. */
    box-shadow: 0 0 0 100vmax var(--surface-preview);
  }
  .doc :global(.mermaid .mnav) {
    position: absolute;
    top: 0;
    left: 0;
    transform-origin: 0 0;
    cursor: grab;
    user-select: none;
    touch-action: none;
    /* Pas de will-change : le SVG est ainsi re-peint à l'échelle courante,
       au lieu d'agrandir une texture bitmap devenue floue au zoom. */
  }
  .doc :global(.mermaid.dragging) {
    user-select: none;
  }
  .doc :global(.mermaid .mnav.grabbing) {
    cursor: grabbing;
  }
  .doc :global(.mermaid svg) {
    max-width: none;
    display: block;
  }
  /* Barre d'outils flottante, visible au survol / au focus / en agrandi. */
  .doc :global(.mermaid .mtoolbar) {
    position: absolute;
    top: 8px;
    right: 8px;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: var(--r-md);
    background: color-mix(in srgb, var(--chip) 88%, transparent);
    backdrop-filter: blur(6px);
    box-shadow: 0 0 0 1px var(--border-strong), 0 4px 14px rgba(0, 0, 0, 0.12);
    opacity: 0;
    transition: opacity 0.15s ease;
    z-index: 2;
  }
  .doc :global(.mermaid:hover .mtoolbar),
  .doc :global(.mermaid:focus-within .mtoolbar),
  .doc :global(.mermaid.expanded .mtoolbar) {
    opacity: 1;
  }
  .doc :global(.mtoolbar button) {
    border: 0;
    background: transparent;
    color: var(--fg-2);
    font-family: var(--font-ui);
    font-size: 12.5px;
    line-height: 1;
    padding: 5px 8px;
    border-radius: calc(var(--r-md) - 2px);
    cursor: pointer;
    white-space: nowrap;
  }
  .doc :global(.mtoolbar button:hover) {
    background: var(--surface-sunken);
    color: var(--fg-bright);
  }
  .doc :global(.mtoolbar button.on) {
    background: var(--accent-soft);
    color: var(--accent-fg);
    box-shadow: inset 0 0 0 1px var(--accent-line);
  }
  .doc :global(.mtoolbar .mpct) {
    min-width: 46px;
    font-variant-numeric: tabular-nums;
  }
  .doc :global(.mtoolbar button.micon) {
    width: 26px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px;
  }
  .doc :global(.mtoolbar button.micon svg) {
    width: 16px;
    height: 16px;
  }
  /* Syntaxe invalide : message discret, source conservée dans un dépliant. */
  .doc :global(.mermaid-error) {
    margin: 0 0 26px;
    padding: 10px 14px;
    border-radius: var(--r-xl);
    background: var(--accent-soft);
    box-shadow: 0 0 0 1px var(--accent-line);
    font-family: var(--font-ui);
    font-size: 13.5px;
    color: var(--accent-fg);
  }
  .doc :global(.mermaid-error p) {
    margin: 0;
  }
  .doc :global(.mermaid-error summary) {
    cursor: pointer;
    margin-top: 6px;
    color: var(--fg-3);
  }
  .doc :global(.mermaid-error pre) {
    margin-top: 8px;
  }
  .doc :global(input[type="checkbox"]) {
    accent-color: var(--accent);
    margin-right: 8px;
  }
</style>
