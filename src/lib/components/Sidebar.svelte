<script lang="ts">
  import Icon from "./Icon.svelte";
  import TreeNode from "./TreeNode.svelte";
  import Outline from "./Outline.svelte";
  import { app } from "$lib/state.svelte";
  import {
    searchFolder,
    type DirEntryInfo,
    type FolderSearchResults,
  } from "$lib/api";

  interface Props {
    onOpenFolder: () => void;
    onOpenPath: (path: string) => void;
    onOpenResult: (path: string, line: number) => void;
    onFileMenu: (entry: DirEntryInfo, x: number, y: number) => void;
    onGoto: (line: number) => void;
    /** Rafraîchit l'arborescence depuis le disque (bouton + watcher). */
    onRefresh: () => void;
    /** Le plan du document n'a qu'une seule place à la fois : en bas de la
        sidebar en Split/Zen, dans le rail « Sur cette page » en Lecture.
        La sidebar du mode Lecture passe donc withOutline à false. */
    withOutline?: boolean;
  }
  let {
    onOpenFolder,
    onOpenPath,
    onOpenResult,
    onFileMenu,
    onGoto,
    onRefresh,
    withOutline = true,
  }: Props = $props();

  let asideEl = $state<HTMLElement>();

  const folderName = $derived(
    app.folderPath ? app.folderPath.split(/[\\/]/).filter(Boolean).pop() : "",
  );

  /* ----- recherche dans tous les Markdown du dossier ----- */
  let query = $state("");
  const trimmedQuery = $derived(query.trim());
  let searching = $state(false);
  let searchError = $state("");
  let results = $state<FolderSearchResults>({ files: [], truncated: false });
  let searchSeq = 0;
  const matchCount = $derived(
    results.files.reduce((total, file) => total + file.matches.length, 0),
  );

  $effect(() => {
    const q = trimmedQuery;
    const root = app.folderPath;
    const seq = ++searchSeq;
    if (!q || !root) {
      results = { files: [], truncated: false };
      searching = false;
      searchError = "";
      return;
    }
    searching = true;
    searchError = "";
    const handle = setTimeout(async () => {
      try {
        const found = await searchFolder(root, q);
        if (seq === searchSeq) results = found;
      } catch (e) {
        if (seq === searchSeq) {
          results = { files: [], truncated: false };
          searchError = String(e);
        }
      } finally {
        if (seq === searchSeq) searching = false;
      }
    }, 250);
    return () => clearTimeout(handle);
  });

  function relativeResultPath(path: string): string {
    if (path.startsWith(app.folderPath)) {
      return path.slice(app.folderPath.length).replace(/^[\\/]+/, "");
    }
    return path;
  }

  /* ----- redimensionnement de la barre (poignée sur le bord droit) ----- */
  const SIDEBAR_MIN = 180;
  const SIDEBAR_MAX = 480;

  function startSidebarDrag(e: PointerEvent) {
    e.preventDefault();
    // bind:this sur un élément toujours rendu : le drag ne peut pas démarrer
    // avant que la poignée existe.
    const el = asideEl!;
    const startX = e.clientX;
    const startWidth = el.getBoundingClientRect().width;
    el.setPointerCapture(e.pointerId);
    // Verrouiller le curseur dès le premier mouvement, même si la poignée ne
    // fait que quelques pixels de large.
    document.body.style.cursor = "col-resize";

    const onMove = (ev: PointerEvent) => {
      const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startWidth + ev.clientX - startX));
      app.sidebarWidth = Math.round(w);
    };
    const onUp = () => {
      document.body.style.cursor = "";
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  }

  /* ----- plan en bas : hauteur ajustable par drag sur la séparation ----- */
  const OUTLINE_MIN = 0.2;
  const OUTLINE_MAX = 0.7;

  function startOutlineDrag(e: PointerEvent) {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    document.body.style.cursor = "row-resize";

    const onMove = (ev: PointerEvent) => {
      const box = asideEl!.getBoundingClientRect();
      const h = (box.bottom - ev.clientY) / box.height;
      app.outlineHeight = Math.min(OUTLINE_MAX, Math.max(OUTLINE_MIN, h));
    };
    const onUp = () => {
      document.body.style.cursor = "";
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  }
</script>

<aside class="sidebar" bind:this={asideEl}>
  <div class="head">
    <span class="title">{folderName || "Aucun dossier"}</span>
    <button
      class="icon-btn small"
      onclick={onRefresh}
      disabled={!app.folderPath}
      title="Rafraîchir l'arborescence"
    >
      <Icon name="sync" size={13} width={1.5} />
    </button>
    <button class="icon-btn small" onclick={onOpenFolder} title="Ouvrir un dossier">
      <Icon name="folder" size={14} width={1.4} />
    </button>
  </div>

  <div class="folder-search">
    <span class="search-icon"><Icon name="search" size={13} width={1.5} /></span>
    <input
      bind:value={query}
      disabled={!app.folderPath}
      placeholder="Rechercher dans le dossier…"
      aria-label="Rechercher dans le contenu et les noms des fichiers Markdown"
      onkeydown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          query = "";
        }
      }}
    />
    {#if query}
      <button class="clear-search" onclick={() => (query = "")} aria-label="Effacer la recherche">
        <Icon name="close" size={11} width={1.4} />
      </button>
    {/if}
  </div>

  <div class="tree" class:search-results={!!trimmedQuery}>
    {#if trimmedQuery}
      {#if searching}
        <div class="search-status" role="status">Recherche dans les fichiers…</div>
      {:else if searchError}
        <div class="search-status error" role="alert">{searchError}</div>
      {:else if results.files.length === 0}
        <div class="search-status">Aucun résultat pour « {trimmedQuery} »</div>
      {:else}
        <div class="search-summary" role="status">
          {results.files.length} fichier{results.files.length > 1 ? "s" : ""}
          {#if matchCount > 0}
            · {matchCount} occurrence{matchCount > 1 ? "s" : ""}
          {/if}
        </div>
        {#each results.files as file (file.path)}
          <section class="result-file">
            <button
              class="result-name"
              onclick={() => onOpenResult(file.path, file.matches[0]?.line ?? 1)}
              title={file.path}
            >
              <Icon name="file" size={13} width={1.4} />
              <span>{file.name}</span>
              {#if file.is_name_match}<span class="name-match">Nom</span>{/if}
            </button>
            <div class="result-path" title={file.path}>{relativeResultPath(file.path)}</div>
            {#each file.matches as match (`${file.path}:${match.line}:${match.col}`)}
              <button class="result-match" onclick={() => onOpenResult(file.path, match.line)}>
                <span class="result-line">{match.line}</span>
                <span class="result-preview">{match.preview}</span>
              </button>
            {/each}
          </section>
        {/each}
        {#if results.truncated}
          <div class="search-status">Résultats limités — précise ta recherche.</div>
        {/if}
      {/if}
    {:else if app.folderEntries.length === 0}
      <button class="empty" onclick={onOpenFolder}>
        <Icon name="folder" size={20} width={1.3} />
        <span>Ouvrir un dossier</span>
      </button>
    {:else}
      {#each app.folderEntries as entry (entry.path)}
        <TreeNode {entry} depth={0} onOpen={onOpenPath} {onFileMenu} />
      {/each}
    {/if}
  </div>

  <!-- Pas de plan quand il n'y a pas de document : un panneau qui annonce
       « aucun titre » sur l'écran d'accueil n'informe de rien. -->
  {#if app.active && withOutline}
    <!-- Séparation arbre/plan : drag vertical pour régler la hauteur du plan
         (20–70 % de la sidebar). Réservée à la souris : le clavier passe par
         l'en-tête cliquable du plan pour le replier. -->
    <div
      class="sep"
      class:hidden={app.outlineCollapsed}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Hauteur du plan"
      onpointerdown={startOutlineDrag}
    ></div>
    <Outline {onGoto} activeLine={app.cursorLine} />
  {/if}

  <!-- Poignée de redimensionnement : à l'extérieur du flux pour ne pas
       manger de place dans la colonne. -->
  <div
    class="drag"
    role="separator"
    aria-orientation="vertical"
    aria-label="Largeur de la barre de dossiers"
    onpointerdown={startSidebarDrag}
  ></div>
</aside>

<style>
  .sidebar {
    width: var(--w-sidebar);
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    position: relative;
    border-right: 1px solid var(--border);
    background: color-mix(in oklab, var(--surface-editor) 40%, transparent);
  }

  /* Zone de saisie généreuse (6 px) autour d'une ligne visible de 1 px au
     survol : le bord droit de la barre reste facile à attraper sans afficher
     en permanence une poignée lourde. */
  .drag {
    position: absolute;
    top: 0;
    right: -3px;
    width: 6px;
    height: 100%;
    cursor: col-resize;
    z-index: 2;
  }
  .drag::after {
    content: "";
    position: absolute;
    top: 0;
    left: 3px;
    width: 1px;
    height: 100%;
    background: var(--accent);
    opacity: 0;
    transition: opacity 120ms ease;
  }
  .drag:hover::after,
  .drag:active::after {
    opacity: 1;
  }

  .head {
    height: 38px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 8px 0 12px;
  }
  .title {
    flex: 1;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fg-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .icon-btn.small {
    width: 22px;
    height: 22px;
    border-radius: var(--r-sm);
  }

  .folder-search {
    position: relative;
    flex-shrink: 0;
    margin: 0 8px 8px;
  }
  .folder-search input {
    width: 100%;
    height: 29px;
    padding: 0 27px 0 29px;
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    outline: none;
    background: var(--surface-sunken);
    color: var(--fg-1);
    font: inherit;
    font-size: 12px;
    user-select: text;
  }
  .folder-search input::placeholder {
    color: var(--fg-4);
  }
  .folder-search input:focus {
    border-color: var(--accent-line);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }
  .folder-search input:disabled {
    opacity: 0.5;
  }
  .search-icon {
    position: absolute;
    left: 9px;
    top: 8px;
    display: flex;
    color: var(--fg-3);
    pointer-events: none;
  }
  .clear-search {
    position: absolute;
    right: 5px;
    top: 4px;
    width: 21px;
    height: 21px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--r-sm);
    color: var(--fg-3);
  }
  .clear-search:hover {
    background: var(--hover);
    color: var(--fg-1);
  }
  .search-summary,
  .search-status {
    padding: 7px 6px;
    color: var(--fg-3);
    font-size: 11.5px;
    line-height: 1.45;
  }
  .search-summary {
    color: var(--fg-2);
    font-weight: 500;
  }
  .search-status.error {
    color: var(--accent-2-fg);
  }
  .result-file {
    padding: 4px 0 6px;
    margin-bottom: 3px;
    border-bottom: 1px solid var(--border);
  }
  .result-name {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 5px;
    border-radius: var(--r-sm);
    color: var(--fg-1);
    font-size: 12px;
    font-weight: 600;
    text-align: left;
  }
  .result-name:hover,
  .result-match:hover {
    background: var(--hover);
  }
  .result-name > span:not(.name-match) {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name-match {
    flex-shrink: 0;
    margin-left: auto;
    padding: 1px 4px;
    border-radius: var(--r-sm);
    background: var(--accent-soft);
    color: var(--accent-fg);
    font-size: 9px;
    font-weight: 600;
    text-transform: uppercase;
  }
  .result-path {
    padding: 0 7px 4px 24px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-4);
    font-size: 10.5px;
    direction: rtl;
    text-align: left;
  }
  .result-match {
    width: 100%;
    display: flex;
    align-items: flex-start;
    gap: 7px;
    padding: 4px 6px 4px 9px;
    border-radius: var(--r-sm);
    color: var(--fg-2);
    font-size: 11.5px;
    line-height: 1.45;
    text-align: left;
  }
  .result-line {
    flex-shrink: 0;
    min-width: 20px;
    color: var(--accent-fg);
    font-family: var(--font-mono);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
  }
  .result-preview {
    min-width: 0;
    overflow: hidden;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }

  .tree {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0 8px 8px;
    display: flex;
    flex-direction: column;
    gap: 1px;
    /* La roulette sur l'arborescence ne doit pas enchaîner ailleurs. */
    overscroll-behavior: contain;
  }

  .sep {
    height: 5px;
    flex-shrink: 0;
    cursor: row-resize;
    /* La zone de saisie déborde sur les deux panneaux voisins : attraper la
       séparation ne demande pas de viser au pixel. */
    margin: -2px 0;
    position: relative;
    z-index: 2;
  }
  .sep::after {
    content: "";
    position: absolute;
    left: 8px;
    right: 8px;
    top: 2px;
    height: 1px;
    background: var(--border-strong);
    transition: background 120ms ease;
  }
  .sep:hover::after,
  .sep:active::after {
    background: var(--accent);
  }
  .sep.hidden {
    display: none;
  }

  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    margin: 24px 4px;
    padding: 22px 12px;
    border-radius: var(--r-xl);
    border: 1px dashed var(--border-strong);
    color: var(--fg-3);
    font-size: 12.5px;
  }
  .empty:hover {
    color: var(--fg-1);
    border-color: var(--accent);
    background: var(--hover);
  }
</style>
