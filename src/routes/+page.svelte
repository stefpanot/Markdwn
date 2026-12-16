<script lang="ts">
  import { tick } from "svelte";
  import { open as openDialog, save as saveDialog, ask } from "@tauri-apps/plugin-dialog";
  // `openPath` est déjà le nom de notre ouverture de document dans l'app ;
  // celui-ci délègue au système, d'où l'alias.
  import { openUrl, openPath as openWithSystem } from "@tauri-apps/plugin-opener";
  import Icon from "$lib/components/Icon.svelte";
  import TitleBar from "$lib/components/TitleBar.svelte";
  import Toolbar from "$lib/components/Toolbar.svelte";
  import ReadingBar from "$lib/components/ReadingBar.svelte";
  import Sidebar from "$lib/components/Sidebar.svelte";
  import Outline from "$lib/components/Outline.svelte";
  import Editor from "$lib/components/Editor.svelte";
  import Preview from "$lib/components/Preview.svelte";
  import StatusBar from "$lib/components/StatusBar.svelte";
  import EmptyState from "$lib/components/EmptyState.svelte";
  import ResizeEdges from "$lib/components/ResizeEdges.svelte";
  import ContextMenu from "$lib/components/ContextMenu.svelte";
  import type { MenuItem } from "$lib/menu";
  import SettingsPanel from "$lib/components/SettingsPanel.svelte";
  import FormatButtons from "$lib/components/FormatButtons.svelte";
  import type { EditAction, FormatKind } from "$lib/formats";
  import CommandPalette, {
    type PaletteCommand,
  } from "$lib/components/CommandPalette.svelte";
  import {
    allowPath,
    appVersion,
    consumeInitialFile,
    findInDocument,
    listDir,
    listMarkdownTree,
    loadConfig,
    openDevtools,
    readDocument,
    relativeFilePath,
    renderMarkdown,
    replaceInDocument,
    resolveLink,
    saveConfig,
    watchFolder,
    writeDocument,
    type DirEntryInfo,
    type SearchMatch,
  } from "$lib/api";
  import { app, isPathUnder, parentDir, type Mode } from "$lib/state.svelte";
  import { htmlToMarkdown } from "$lib/html2md";
  import { checkForUpdates } from "$lib/updater";
  import { listen } from "@tauri-apps/api/event";
  import FindPanel from "$lib/components/FindPanel.svelte";

  let editor = $state<ReturnType<typeof Editor> | undefined>();
  let preview = $state<ReturnType<typeof Preview> | undefined>();
  let error = $state("");

  /* ---------- configuration : charger avant d'écrire quoi que ce soit ------ */
  // Drapeau NON réactif : un `$state` ici ferait boucler l'effet sur lui-même.
  let hydrationStarted = false;

  $effect(() => {
    if (hydrationStarted) return;
    hydrationStarted = true;
    (async () => {
      try {
        const loaded = await loadConfig();
        app.applyConfig(loaded.config);
        app.configPath = loaded.path;
        app.version = await appVersion();
        if (loaded.warning) error = loaded.warning;
        if (loaded.config.restoreLastFolder && loaded.config.lastFolder) {
          // Le dossier a pu être déplacé ou supprimé depuis : ce n'est pas une
          // erreur à afficher, juste un dossier qu'on ne rouvre pas.
          // allowPath : la restauration vient d'un choix utilisateur passé.
          try {
            await allowPath(loaded.config.lastFolder);
            await refreshFolder(loaded.config.lastFolder);
          } catch {
            /* ignoré volontairement */
          }
        }
        // Sans dossier ouvert, la barre latérale n'a rien à montrer : masquée
        // par défaut au lancement. Ouvrir un dossier la réaffiche.
        if (!app.folderPath) app.sidebarVisible = false;
      } catch {
        /* Hors Tauri (serveur Vite nu) : on reste sur les valeurs par défaut. */
      } finally {
        app.hydrated = true;
      }
      // Vérification silencieuse des mises à jour, une fois hydraté. Rien ne
      // s'affiche tant qu'il n'y a pas de mise à jour disponible.
      if (app.autoUpdate) void checkForUpdates(false);
      // Fichier passé au lancement (association Windows « ouvrir avec ») :
      // ouvert une fois hydraté. L'écoute « open-file » couvre les
      // double-clics suivants, déroutés par le plugin single-instance vers
      // l'instance existante au lieu d'en lancer une seconde.
      try {
        const initial = await consumeInitialFile();
        if (initial) {
          // « Ouvrir avec » : l'action utilisateur d'origine, on l'enregistre.
          await allowPath(initial);
          await openPath(initial);
          // L'arbre suit le fichier : on charge son dossier parent et on le
          // révèle, même si la barre de dossiers était masquée (item 5).
          await revealActiveInSidebar();
        }
        await listen<string>("open-file", async (e) => {
          // Double-clic Windows dérouté par le plugin single-instance.
          await allowPath(e.payload);
          await openPath(e.payload);
          await revealActiveInSidebar();
        });
        // Watcher Rust (K2.8) : toute modification sur disque dans le dossier
        // ouvert débouche sur un refresh débouncé, sans jamais refermer
        // l'arborescence. Hors Tauri, la commande n'existe pas : ignoré.
        await listen<string>("folder-changed", () => scheduleFolderRefresh());
      } catch {
        /* Hors Tauri : ni argument ni événement à traiter. */
      }
    })();
  });

  // Enregistrement débonucé. Le garde `hydrated` est essentiel : sans lui, le
  // premier rendu écraserait le fichier avec les valeurs par défaut.
  $effect(() => {
    const snapshot = app.toConfig();
    if (!app.hydrated) return;
    const handle = setTimeout(() => {
      saveConfig(snapshot).catch(() => {
        /* disque plein, droits : on ne bloque pas l'édition pour autant */
      });
    }, 400);
    return () => clearTimeout(handle);
  });

  /* ---------- rendu : debounce, jamais de reparse à chaque frappe ---------- */
  /** Dernier texte dont on a demandé le rendu. Le rendu Rust tourne hors du
      thread de l'interface : deux rendus peuvent se croiser, et un résultat
      ancien arrivé en retard ne doit pas écraser l'aperçu d'un texte plus
      récent. Comparer le TEXTE (et non un numéro de requête) laisse passer
      deux rendus identiques — utile à handleLink, qui force un rendu
      immédiat pendant que le rendu débouncé du même document est en route. */
  let renderTarget: string | null = null;

  async function renderNow(source: string) {
    renderTarget = source;
    try {
      const rendered = await renderMarkdown(source);
      if (source !== renderTarget) return;
      app.rendered = rendered;
      error = "";
    } catch (e) {
      if (source === renderTarget) error = String(e);
    }
  }

  $effect(() => {
    const doc = app.active;
    // Aucun document : purger le rendu, sinon l'écran d'accueil garderait un
    // sommaire et des compteurs qui ne correspondent plus à rien. Un rendu
    // encore en route ne doit pas le ressusciter.
    if (!doc) {
      renderTarget = null;
      app.rendered = null;
      return;
    }
    const source = doc.content;
    const handle = setTimeout(() => renderNow(source), 80);
    return () => clearTimeout(handle);
  });

  /* ---------- scroll synchronisé, avec verrou de direction ---------- */
  let lock: "editor" | "preview" | null = null;
  let lockTimer: ReturnType<typeof setTimeout>;

  function acquire(who: "editor" | "preview") {
    if (lock && lock !== who) return false;
    lock = who;
    clearTimeout(lockTimer);
    lockTimer = setTimeout(() => (lock = null), 150);
    return true;
  }

  function fromEditor(line: number) {
    if (!app.syncScroll || app.mode !== "split") return;
    if (!acquire("editor")) return;
    preview?.scrollToLine(line);
  }

  function fromPreview(line: number) {
    if (!app.syncScroll || app.mode !== "split") return;
    if (!acquire("preview")) return;
    editor?.scrollToLine(line);
  }

  /** Mode Lecture : pas de curseur — la position de lecture vient du
      défilement de l'aperçu, et c'est elle qui synchronise le plan. */
  function fromReadScroll(line: number) {
    app.cursorLine = line;
  }

  /** Surlignage de la sélection dans l'aperçu (0,0 = sélection vide). */
  function fromEditorSelect(fromLine: number, toLine: number) {
    preview?.highlightSelection(fromLine, toLine);
  }

  /* ---------- historique entre documents ---------- */
  let history = $state<string[]>([]);
  let hIndex = $state(-1);
  const canBack = $derived(hIndex > 0);
  const canForward = $derived(hIndex >= 0 && hIndex < history.length - 1);

  function pushHistory(path: string) {
    if (!path || history[hIndex] === path) return;
    history = [...history.slice(0, hIndex + 1), path];
    hIndex = history.length - 1;
  }

  function activatePath(path: string) {
    const i = app.docs.findIndex((d) => d.path === path);
    if (i >= 0) app.activeIndex = i;
    else openPath(path);
  }

  function goBack() {
    if (!canBack) return;
    hIndex -= 1;
    activatePath(history[hIndex]);
  }

  function goForward() {
    if (!canForward) return;
    hIndex += 1;
    activatePath(history[hIndex]);
  }

  /* ---------- parcours du dossier, dans l'ordre de l'arborescence ---------- */
  const fileIndex = $derived(app.folderFiles.indexOf(app.active?.path ?? ""));
  const canPrevFile = $derived(app.folderFiles.length > 0 && fileIndex !== 0);
  const canNextFile = $derived(
    app.folderFiles.length > 0 && fileIndex !== app.folderFiles.length - 1,
  );

  function stepFile(dir: -1 | 1) {
    const files = app.folderFiles;
    if (files.length === 0) return;
    const i = files.indexOf(app.active?.path ?? "");
    // Document hors du dossier ouvert : on entre par le bout correspondant.
    const next = i < 0 ? (dir === 1 ? 0 : files.length - 1) : i + dir;
    if (next < 0 || next >= files.length) return;
    openPath(files[next]);
  }

  /* ---------- fichiers ---------- */
  /** Numéro de la dernière ouverture demandée. Les lectures disque tournent
      hors du thread de l'interface et peuvent finir dans le désordre : seule
      la plus récente l'emporte — deux clics rapides dans l'arbre ouvrent le
      second fichier, jamais le premier par-dessus. */
  let openSeq = 0;

  async function openPath(path: string, opts: { newTab?: boolean } = {}) {
    const seq = ++openSeq;
    try {
      const doc = await readDocument(path);
      if (seq !== openSeq) return;
      app.open(doc, { forceNew: opts.newTab });
      pushHistory(path);
      error = "";
    } catch (e) {
      if (seq === openSeq) error = String(e);
    }
  }

  /** Ouvre un résultat de recherche globale à sa ligne. En Lecture, on force
      d'abord le rendu du nouveau document pour que le défilement ait une cible. */
  async function openSearchResult(path: string, line: number) {
    await openPath(path);
    if (app.active?.path !== path) return;
    if (app.mode === "read") await renderNow(app.active.content);
    await tick();
    gotoLine(line);
  }

  async function openFile() {
    let picked: string | string[] | null = null;
    try {
      picked = await openDialog({
        multiple: false,
        filters: [{ name: "Markdown", extensions: ["md", "markdown", "mdown", "mkd"] }],
      });
    } catch {
      // Serveur Vite nu : la boîte de dialogue est un plugin Tauri, absent
      // hors de l'app. Sans ce garde, le rejet serait invisible.
      error = "Ouvrir un fichier n'est disponible que dans l'application de bureau.";
      return;
    }
    if (typeof picked === "string") {
      await allowPath(picked);
      await openPath(picked);
    }
  }

  /** Dernière racine transmise au watcher : on ne (re)lance la surveillance
      que quand elle change — jamais pour un simple refresh après enregistrement. */
  let watchedRoot = "";
  /** Vrai quand le watcher Rust surveille la racine courante : il signale
      alors lui-même créations, suppressions et renommages, et les relectures
      de secours (retour de focus, après enregistrement) n'ont plus lieu
      d'être. Faux s'il a échoué : ce sont elles qui prennent le relais. */
  let watcherActive = false;

  /** Numéro de la dernière relecture lancée, et la racine qu'elle vise. Les
      commandes disque tournent hors du thread de l'interface : deux relectures
      peuvent se croiser (ouverture d'un dossier pendant un refresh du
      watcher), et seule la plus récente doit s'appliquer. */
  let folderSeq = 0;
  let targetRoot = "";

  /** Relit le dossier depuis le disque. Changement de racine : l'état de
      l'arbre précédent est oublié. Simple refresh : rien n'est démonté — les
      dossiers dépliés se relisent en place et seuls les changements réels
      touchent l'arbre affiché (un refresh sans changement ne coûte rien à
      l'interface). Avant, chaque refresh vidait tout le cache : l'arbre
      déplié disparaissait puis se reconstruisait dossier par dossier. */
  async function refreshFolder(path: string) {
    const seq = ++folderSeq;
    targetRoot = path;
    let entries: DirEntryInfo[];
    let files: string[];
    try {
      [entries, files] = await Promise.all([listDir(path), listMarkdownTree(path)]);
    } catch (e) {
      // Racine illisible : les refreshs de fond reviennent à celle affichée.
      if (seq === folderSeq) targetRoot = app.folderPath;
      throw e;
    }
    if (seq !== folderSeq) return;

    const sameRoot = path === app.folderPath;
    if (!sameRoot) app.resetTree();
    if (!sameRoot || !sameEntries(app.folderEntries, entries)) app.folderEntries = entries;
    if (!sameRoot || !sameList(app.folderFiles, files)) app.folderFiles = files;
    app.folderPath = path;
    if (sameRoot) void reloadLoadedFolders(seq);

    // La surveillance suit la racine courante. En cas d'échec, le bouton
    // refresh et le retour de focus de la fenêtre servent de filets.
    if (path !== watchedRoot) {
      watchedRoot = path;
      watcherActive = false;
      watchFolder(path)
        .then(() => {
          if (watchedRoot === path) watcherActive = true;
        })
        .catch(() => {});
    }
  }

  /** Relit les sous-dossiers déjà chargés, en place. Un dossier replié est
      simplement oublié : il se relira s'il est rouvert. */
  async function reloadLoadedFolders(seq: number) {
    const dirs = [...app.treeChildren.keys()];
    await Promise.all(
      dirs.map(async (dir) => {
        if (!app.treeExpanded[dir]) {
          app.treeChildren.delete(dir);
          return;
        }
        let next: DirEntryInfo[];
        try {
          next = await listDir(dir);
        } catch {
          next = []; // dossier supprimé ou devenu illisible
        }
        if (seq !== folderSeq) return;
        const prev = app.treeChildren.get(dir);
        if (!prev || !sameEntries(prev, next)) app.treeChildren.set(dir, next);
      }),
    );
  }

  function sameEntries(a: DirEntryInfo[], b: DirEntryInfo[]): boolean {
    return (
      a.length === b.length &&
      a.every((x, i) => x.path === b[i].path && x.name === b[i].name && x.is_dir === b[i].is_dir)
    );
  }

  function sameList(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }

  /* Refresh débouncé (~300 ms) : le watcher Rust émet par rafales quand un
     outil externe touche plusieurs fichiers d'un coup. Le débounce couvre
     aussi le retour de focus de la fenêtre. La racine visée est celle de la
     DERNIÈRE demande, pas forcément celle affichée : un refresh de fond qui
     tombe pendant l'ouverture d'un dossier ne doit pas la supplanter. */
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleFolderRefresh() {
    if (!app.folderPath) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      const path = targetRoot || app.folderPath;
      if (path) refreshFolder(path).catch(() => {});
    }, 300);
  }

  /** Bouton « rafraîchir » de la sidebar : immédiat, sans délai de debounce. */
  function refreshNow() {
    const path = targetRoot || app.folderPath;
    if (path) refreshFolder(path).catch(() => {});
  }

  /** Retour dans la fenêtre : relecture de secours, seulement si le watcher
      n'est pas là pour signaler les changements faits entre-temps. */
  function onWindowFocus() {
    if (!watcherActive) scheduleFolderRefresh();
  }

  /** Révèle le document actif dans la barre latérale. Hors du dossier ouvert
      (ou sans dossier ouvert) : on charge le dossier parent du fichier —
      l'arbre ne doit pas rester déconnecté du document affiché. Dedans :
      simple expansion et sélection. */
  async function revealActiveInSidebar() {
    const doc = app.active;
    if (!doc?.path) return;
    if (!isPathUnder(doc.path, app.folderPath)) {
      try {
        const parent = parentDir(doc.path);
        await allowPath(parent);
        await refreshFolder(parent);
      } catch (e) {
        error = String(e);
        return;
      }
    }
    app.sidebarVisible = true;
    app.revealPath = doc.path;
    app.revealTick += 1;
  }

  /* Suivi du document actif (réglable dans Paramètres) : à chaque changement
     d'onglet/document, l'arbre déplie les ancêtres, défile et surligne —
     mais UNIQUEMENT si le fichier vit sous le dossier ouvert. Hors de là,
     changer de dossier tout seul serait trop intrusif : le bouton « Révéler
     dans la barre latérale » reste le geste manuel. */
  $effect(() => {
    const path = app.active?.path;
    if (!path || !app.followActive) return;
    if (!isPathUnder(path, app.folderPath)) return;
    app.revealPath = path;
    app.revealTick += 1;
  });

  /* ----- splitter éditeur/aperçu (mode Split) : drag + ratio persisté ----- */
  let splitAreaEl = $state<HTMLDivElement>();
  const SPLIT_MIN = 0.2;
  const SPLIT_MAX = 0.8;

  function startSplitDrag(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const splitter = e.currentTarget as HTMLElement;
    splitter.setPointerCapture(e.pointerId);
    document.body.style.cursor = "col-resize";

    const onMove = (ev: PointerEvent) => {
      // Ratio dans l'espace éditeur+aperçu, indépendant de la présence de
      // la barre de dossiers : la mesure se fait sur la zone elle-même.
      const box = splitAreaEl!.getBoundingClientRect();
      const r = (ev.clientX - box.left) / box.width;
      app.splitRatio = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, r));
    };
    const onUp = () => {
      document.body.style.cursor = "";
      splitter.removeEventListener("pointermove", onMove);
      splitter.removeEventListener("pointerup", onUp);
      splitter.removeEventListener("pointercancel", onUp);
    };
    splitter.addEventListener("pointermove", onMove);
    splitter.addEventListener("pointerup", onUp);
    splitter.addEventListener("pointercancel", onUp);
  }

  /* ----- rail « Sur cette page » (mode Lecture) : drag de largeur ----- */
  const TOC_MIN = 200;
  const TOC_MAX = 420;

  function startTocDrag(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    document.body.style.cursor = "col-resize";

    const onMove = (ev: PointerEvent) => {
      // Le rail est ancré à droite : sa largeur se mesure depuis le bord
      // droit de la fenêtre d'application.
      const box = handle.parentElement!.getBoundingClientRect();
      const w = box.right - ev.clientX;
      app.tocWidth = Math.round(Math.min(TOC_MAX, Math.max(TOC_MIN, w)));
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

  async function openFolder() {
    let picked: string | string[] | null = null;
    try {
      picked = await openDialog({ directory: true, multiple: false });
    } catch {
      // Même garde que openFile : le dialogue est un plugin Tauri.
      error = "Ouvrir un dossier n'est disponible que dans l'application de bureau.";
      return;
    }
    if (typeof picked !== "string") return;
    try {
      await allowPath(picked);
      await refreshFolder(picked);
      app.sidebarVisible = true;
      error = "";
    } catch (e) {
      error = String(e);
    }
  }

  // Dialogue natif commun à Enregistrer (document sans chemin) et Enregistrer
  // sous. `null` = dialogue annulé ou indisponible (hors Tauri).
  async function pickSavePath(defaultPath: string): Promise<string | null> {
    let picked: string | null = null;
    try {
      picked = await saveDialog({
        defaultPath,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
    } catch {
      // Même garde que openFile : le dialogue est un plugin Tauri.
      error = "Enregistrer sous n'est disponible que dans l'application de bureau.";
      return null;
    }
    if (typeof picked !== "string") return null;
    // Le chemin choisi devient inscriptible (garde Rust, issue #4) et son
    // dossier accessible au protocole asset:.
    await allowPath(picked);
    return picked;
  }

  async function writeTo(path: string) {
    const doc = app.active;
    if (!doc) return;
    try {
      await writeDocument(path, doc.content);
      // L'onglet suit le nouveau chemin : après un « sous », les Ctrl+S
      // suivants écrivent à la copie, l'original reste intact.
      app.markSaved(path, path.split(/[\\/]/).pop() ?? doc.name);
      // Un nouveau fichier (Enregistrer sous) doit apparaître dans l'arbre :
      // le watcher le signale de lui-même ; sans lui, relecture débouncée.
      // Jamais attendue ici : l'enregistrement est fini, l'arbre suivra.
      if (!watcherActive) scheduleFolderRefresh();
      error = "";
    } catch (e) {
      error = String(e);
    }
  }

  async function save() {
    const doc = app.active;
    if (!doc) return;
    // `path` vaut "" (et non undefined) pour un document jamais enregistré :
    // le ?? ne déclencherait jamais le dialogue, et « Enregistrer » sur un
    // nouveau document ne ferait rien.
    const path = doc.path || (await pickSavePath(doc.name));
    if (path) await writeTo(path);
  }

  async function saveAs() {
    const doc = app.active;
    if (!doc) return;
    // Chemin courant par défaut : permet de renommer en un clic sans naviguer.
    const path = await pickSavePath(doc.path || doc.name);
    if (path) await writeTo(path);
  }

  /* ---------- recherche / remplacement (Ctrl+H) ---------- */
  let findOpen = $state(false);
  let findQuery = $state("");
  let findReplacement = $state("");
  let findCase = $state(false);
  let findWord = $state(false);
  let findMatches = $state<SearchMatch[]>([]);
  let findCurrent = $state(0);
  let findPanel = $state<ReturnType<typeof FindPanel> | undefined>(undefined);
  /** Signature de la dernière recherche qui a SÉLECTIONNÉ : la frappe dans le
      document recalcule les occurrences sans voler la sélection ; seule une
      requête ou une option différente re-sélectionne. */
  let findSignature = "";
  let findSeq = 0;

  function openFind() {
    if (app.mode !== "split") return;
    findOpen = true;
    // Ctrl+H sur un panneau déjà ouvert : recentrer la saisie.
    findPanel?.focusQuery();
  }

  function closeFind() {
    findOpen = false;
    editor?.focus();
  }

  function selectFindMatch() {
    const m = findMatches[findCurrent];
    if (m) editor?.selectRange(m.index, m.index + m.len);
  }

  // Recalcul des occurrences : debounce comme le rendu, lecture réactive de la
  // requête, des options et du contenu. Le moteur vit en Rust (Piste 2).
  $effect(() => {
    const query = findQuery;
    const options = { caseSensitive: findCase, wholeWord: findWord };
    const content = app.active?.content;
    const seq = ++findSeq;
    if (!findOpen || !query || content === undefined) {
      // Réinitialiser la signature : rouvrir le panneau avec la même requête
      // doit re-sélectionner, pas rester sur « aucun résultat » figé.
      findSignature = "";
      findMatches = [];
      findCurrent = 0;
      return;
    }
    const handle = setTimeout(async () => {
      try {
        const found = await findInDocument(content, query, options);
        // Réponse périmée : une frappe plus récente a relancé le calcul.
        if (seq !== findSeq) return;
        // Contenu modifié entre-temps : le prochain déclenchement corrigera.
        if (app.active?.content !== content) return;
        findMatches = found;
        if (findCurrent > found.length - 1) findCurrent = Math.max(0, found.length - 1);
        const signature = JSON.stringify([query, findCase, findWord]);
        if (signature !== findSignature) {
          findSignature = signature;
          selectFindMatch();
        }
      } catch (e) {
        error = String(e);
      }
    }, 80);
    return () => clearTimeout(handle);
  });

  function nextFind() {
    if (findMatches.length === 0) return;
    findCurrent = (findCurrent + 1) % findMatches.length;
    selectFindMatch();
  }

  function prevFind() {
    if (findMatches.length === 0) return;
    findCurrent = (findCurrent - 1 + findMatches.length) % findMatches.length;
    selectFindMatch();
  }

  function replaceFind() {
    const m = findMatches[findCurrent];
    const doc = app.active;
    if (!m || !doc) return;
    // Garde contre les offsets périmés : le recalcul est débouncé, un double
    // clic rapide ne doit pas écrire à un endroit qui a bougé.
    if (doc.content.slice(m.index, m.index + m.len) !== m.text) return;
    editor?.replaceRange(m.index, m.index + m.len, findReplacement);
    // Le changement de contenu relance le recalcul ; l'occurrence suivante se
    // retrouve à l'indice courant — comportement « avancer ».
  }

  async function replaceAllFind() {
    const content = app.active?.content;
    if (!content || !findQuery) return;
    try {
      const options = { caseSensitive: findCase, wholeWord: findWord };
      const next = await replaceInDocument(content, findQuery, findReplacement, options);
      if (next !== content) editor?.setContent(next);
    } catch (e) {
      error = String(e);
    }
  }

  function newDocument() {
    app.newBlank();
  }

  /* ---------- suivre les liens : c'est ce qui fait un navigateur de doc ------ */
  function splitFragment(href: string): [string, string] {
    const i = href.indexOf("#");
    if (i < 0) return [href, ""];
    return [href.slice(0, i), decodeURIComponent(href.slice(i + 1))];
  }

  async function jumpToAnchor(slug: string) {
    if (!slug) return;
    // Laisser le DOM se peindre avant de mesurer la position de l'ancre.
    await new Promise(requestAnimationFrame);
    if (!preview?.scrollToAnchor(slug)) error = `Ancre introuvable : #${slug}`;
  }

  async function handleLink(href: string) {
    // Schéma explicite : ça sort de l'app, vers le navigateur ou le client mail.
    if (/^(https?|mailto|tel):/i.test(href)) {
      try {
        await openUrl(href);
      } catch (e) {
        error = String(e);
      }
      return;
    }

    const [target, fragment] = splitFragment(href);

    // Ancre pure : on reste dans le document courant.
    if (!target) {
      jumpToAnchor(fragment);
      return;
    }

    const from = app.active?.path;
    if (!from) {
      error = "Enregistre ce document pour que ses liens relatifs soient résolus.";
      return;
    }

    try {
      const link = await resolveLink(from, target);
      if (!link.exists) {
        error = `Introuvable : ${link.path}`;
        return;
      }
      // Une image, un PDF, un .csv : ça part vers l'application système.
      if (!link.is_markdown) {
        await openWithSystem(link.path);
        return;
      }

      // Même garde que openPath : une ouverture plus récente l'emporte.
      const seq = ++openSeq;
      const doc = await readDocument(link.path);
      if (seq !== openSeq) return;
      app.open(doc);
      pushHistory(link.path);
      // Rendu immédiat plutôt qu'attendre le debounce : l'ancre a besoin du
      // DOM final pour être mesurée.
      await renderNow(doc.content);
      if (fragment) await jumpToAnchor(fragment);
    } catch (e) {
      error = String(e);
    }
  }

  /* ---------- fermeture d'onglets ---------- */
  async function closeTabs(scope: "one" | "others" | "all", index: number) {
    const indices = app.indicesFor(scope, index);
    const unsaved = indices.filter((i) => {
      const d = app.docs[i];
      return d.content !== d.savedContent;
    });

    // Ne jamais jeter du travail sans le dire.
    if (unsaved.length > 0) {
      const names = unsaved.map((i) => app.docs[i].name).join(", ");
      const message =
        unsaved.length === 1
          ? `« ${names} » contient des modifications non enregistrées.`
          : `${unsaved.length} documents contiennent des modifications non enregistrées :\n${names}`;
      let confirmed = false;
      try {
        confirmed = await ask(message, {
          title: "Fermer sans enregistrer ?",
          kind: "warning",
          okLabel: "Fermer sans enregistrer",
          cancelLabel: "Annuler",
        });
      } catch (e) {
        error = String(e);
        return;
      }
      if (!confirmed) return;
    }

    app.closeMany(indices);
  }

  let menu = $state<{ x: number; y: number; index: number } | null>(null);
  /* ---------- barre de menus façon Zed : logo + entrées inline ----------
     Ultra-compacte dans la titlebar, chaque entrée ouvre son dropdown.
     Le logo ouvre le menu « Application » (paramètres, mises à jour…). */
  let appMenu = $state<{ label: string; x: number; y: number } | null>(null);

  const appMenus = $derived.by((): Record<string, MenuItem[]> => ({
    Fichier: [
      { label: "Nouveau document", keys: "Ctrl+N", run: newDocument },
      { label: "Ouvrir un fichier…", keys: "Ctrl+O", run: openFile },
      { label: "Ouvrir un dossier…", run: openFolder },
      {
        label: "Révéler dans la barre latérale",
        disabled: !app.active?.path,
        run: () => void revealActiveInSidebar(),
      },
      { label: "Enregistrer", keys: "Ctrl+S", disabled: !app.active, run: save },
      {
        label: "Enregistrer sous…",
        keys: "Ctrl+Shift+S",
        disabled: !app.active,
        run: saveAs,
      },
    ],
    Édition: [
      {
        label: "Annuler",
        keys: "Ctrl+Z",
        disabled: !app.active,
        run: () => editor?.undoEdit(),
      },
      {
        label: "Rétablir",
        keys: "Ctrl+Y",
        disabled: !app.active,
        run: () => editor?.redoEdit(),
      },
      { label: "Couper", disabled: !app.active, run: cutSelection },
      { label: "Copier", disabled: !app.active, run: copySelection },
      { label: "Coller", disabled: !app.active, run: pasteClipboard },
      {
        label: "Coller HTML en Markdown",
        disabled: !app.active,
        run: pasteHtmlAsMarkdown,
      },
      {
        label: "Copier le Markdown en HTML",
        disabled: !app.active,
        run: copyMarkdownAsHtml,
      },
      {
        label: "Rechercher et remplacer…",
        keys: "Ctrl+H",
        disabled: app.mode !== "split",
        run: openFind,
      },
    ],
    Affichage: [
      {
        label: "Lecture",
        keys: "Ctrl+1",
        checked: app.mode === "read",
        run: () => (app.mode = "read"),
      },
      {
        label: "Split",
        keys: "Ctrl+2",
        checked: app.mode === "split",
        run: () => (app.mode = "split"),
      },
      {
        label: "Zen",
        keys: "Ctrl+3",
        checked: app.mode === "zen",
        run: () => (app.mode = "zen"),
      },
      {
        label: "Barre de dossiers",
        keys: "Ctrl+B",
        checked: app.sidebarVisible,
        run: () => (app.sidebarVisible = !app.sidebarVisible),
      },
      {
        label: "Thème sombre",
        checked: app.theme === "dark",
        run: () => (app.theme = app.theme === "dark" ? "light" : "dark"),
      },
    ],
    Application: [
      {
        label: "Paramètres…",
        keys: "Ctrl+,",
        run: () => (app.settingsOpen = true),
      },
      {
        label: "Rechercher des mises à jour…",
        run: () => void checkForUpdates(true),
      },
      {
        label: "Palette de commandes…",
        keys: "Ctrl+K",
        run: () => (app.paletteOpen = true),
      },
    ],
  }));

  const menuBarEntries = ["Fichier", "Édition", "Affichage"];

  function openAppMenu(label: string, x: number, y: number) {
    appMenu = { label, x, y };
  }

  /* Bascule au survol : quand un menu est ouvert, glisser sur une autre
     entrée ouvre la sienne — comportement des barres de menus classiques. */
  function hoverAppMenu(label: string, x: number, y: number) {
    if (appMenu) appMenu = { label, x, y };
  }

  /* ---------- palette de commandes (Ctrl+K) : mêmes actions que les menus -- */
  const paletteCommands = $derived.by((): PaletteCommand[] => [
    { id: "new", label: "Nouveau document", icon: "plus", keys: "Ctrl+N", run: newDocument },
    { id: "open-file", label: "Ouvrir un fichier…", icon: "file", keys: "Ctrl+O", run: openFile },
    { id: "open-folder", label: "Ouvrir un dossier…", icon: "folder", run: openFolder },
    ...(app.active
      ? [
          {
            id: "save",
            label: "Enregistrer",
            icon: "save",
            keys: "Ctrl+S",
            run: save,
          } satisfies PaletteCommand,
          {
            id: "save-as",
            label: "Enregistrer sous…",
            icon: "save",
            keywords: "dupliquer copie copier renommer export",
            keys: "Ctrl+Shift+S",
            run: saveAs,
          } satisfies PaletteCommand,
          ...(app.mode === "split"
            ? [
                {
                  id: "find",
                  label: "Rechercher et remplacer…",
                  icon: "search",
                  keywords: "chercher search replace",
                  keys: "Ctrl+H",
                  run: openFind,
                } satisfies PaletteCommand,
              ]
            : []),
          {
            id: "close-tab",
            label: "Fermer l'onglet",
            icon: "close",
            keys: "Ctrl+W",
            run: () => closeTabs("one", app.activeIndex),
          } satisfies PaletteCommand,
          {
            id: "reveal",
            label: "Révéler dans la barre latérale",
            icon: "locate",
            keywords: "arborescence dossier chemin tree breadcrumb",
            run: () => void revealActiveInSidebar(),
          } satisfies PaletteCommand,
        ]
      : []),
    {
      id: "mode-read",
      label: "Basculer en mode Lecture",
      icon: "view-preview",
      keys: "Ctrl+1",
      keywords: "lire read",
      run: () => (app.mode = "read"),
    },
    {
      id: "mode-split",
      label: "Basculer en mode Split",
      icon: "view-split",
      keys: "Ctrl+2",
      run: () => (app.mode = "split"),
    },
    {
      id: "mode-zen",
      label: "Basculer en mode Zen",
      icon: "zen",
      keys: "Ctrl+3",
      keywords: "écrire focus",
      run: () => (app.mode = "zen"),
    },
    {
      id: "sidebar",
      label: "Afficher / masquer la barre de dossiers",
      icon: "sidebar",
      keys: "Ctrl+B",
      run: () => (app.sidebarVisible = !app.sidebarVisible),
    },
    {
      id: "theme",
      label: app.theme === "dark" ? "Passer au thème clair" : "Passer au thème sombre",
      icon: app.theme === "dark" ? "sun" : "moon",
      keywords: "theme dark light sombre clair",
      run: () => (app.theme = app.theme === "dark" ? "light" : "dark"),
    },
    {
      id: "settings",
      label: "Paramètres…",
      icon: "settings",
      keys: "Ctrl+,",
      run: () => (app.settingsOpen = true),
    },
  ]);

  async function revealConfig() {
    const dir = app.configPath.replace(/[\\/][^\\/]+$/, "");
    if (!dir) return;
    try {
      await openWithSystem(dir);
    } catch (e) {
      error = String(e);
    }
  }

  const menuItems = $derived.by((): MenuItem[] => {
    if (!menu) return [];
    const i = menu.index;
    const doc = app.docs[i];
    const items: MenuItem[] = [];
    if (doc?.path) {
      items.push(
        {
          label: "Copier le chemin absolu",
          run: () => void copyFilePath(doc.path, false),
        },
        {
          label: "Copier le chemin relatif",
          disabled: !app.active?.path,
          run: () => void copyFilePath(doc.path, true),
        },
      );
    }
    items.push(
      { label: "Fermer", separatorBefore: items.length > 0, run: () => closeTabs("one", i) },
      {
        label: "Fermer les autres",
        disabled: app.docs.length < 2,
        run: () => closeTabs("others", i),
      },
      { label: "Fermer tout", separatorBefore: true, run: () => closeTabs("all", i) },
    );
    return items;
  });

  /* ---------- chemins de fichiers : arborescence, onglet et fil d'Ariane ---------- */
  let fileMenu = $state<{ path: string; x: number; y: number } | null>(null);

  function openPathMenu(path: string, x: number, y: number) {
    ctxMenu = null;
    fileMenu = { path, x, y };
  }

  function openFileMenu(entry: DirEntryInfo, x: number, y: number) {
    openPathMenu(entry.path, x, y);
  }

  /** Copie dans le presse-papiers, quel que soit le mode d'affichage. Le
      chemin relatif est calculé en Rust depuis le dossier du document actif,
      pour pouvoir être collé directement dans un lien Markdown. */
  async function copyFilePath(target: string, relative: boolean) {
    const from = app.active?.path;
    if (relative && !from) {
      error = "Enregistre le document actif pour calculer un chemin relatif.";
      return;
    }
    try {
      const text = relative && from ? await relativeFilePath(from, target) : target;
      await navigator.clipboard.writeText(text);
      error = "";
    } catch (e) {
      error = `Copie du chemin impossible : ${String(e)}`;
    }
  }

  function copyActiveFilePath(relative = false) {
    const path = app.active?.path;
    if (path) void copyFilePath(path, relative);
  }

  const fileMenuItems = $derived.by((): MenuItem[] => {
    const m = fileMenu;
    if (!m) return [];
    return [
      {
        label: "Copier le chemin absolu",
        run: () => void copyFilePath(m.path, false),
      },
      {
        label: "Copier le chemin relatif",
        disabled: !app.active?.path,
        run: () => void copyFilePath(m.path, true),
      },
    ];
  });

  /* ---------- formatage ---------- */
  function format(kind: FormatKind) {
    switch (kind) {
      case "bold":
        editor?.wrap("**");
        break;
      case "italic":
        editor?.wrap("*");
        break;
      case "code":
        editor?.wrap("`");
        break;
      case "codeblock":
        editor?.codeBlock();
        break;
      case "strike":
        editor?.wrap("~~");
        break;
      case "mark":
        editor?.wrap("==");
        break;
      case "link":
        editor?.wrap("[", "](url)");
        break;
      case "list":
        editor?.prefixLines("- ");
        break;
      case "quote":
        editor?.prefixLines("> ");
        break;
    }
  }

  /* Actions du menu d'édition (bouton smiley) : répliques du menu contextuel.
     Le presse-papiers vit dans la webview ; navigator.clipboard est permis
     ici (origine tauri.localhost, geste utilisateur). */
  function editAction(action: EditAction) {
    if (!editor) return;
    if (action === "cut") {
      const text = editor.selectedText();
      if (!text) return;
      navigator.clipboard.writeText(text).catch(() => {});
      editor.replaceSelection("");
    } else if (action === "copy") {
      const text = editor.selectedText();
      if (!text) return;
      navigator.clipboard.writeText(text).catch(() => {});
      editor.focus();
    } else if (action === "paste") {
      navigator.clipboard
        .readText()
        .then((text) => editor?.replaceSelection(text))
        .catch(() => {
          error = "Le collage depuis le menu n'a pas été autorisé — Ctrl+V fonctionne toujours.";
        });
    } else {
      editor.selectAllText();
    }
  }

  function gotoLine(line: number) {
    if (app.mode === "read") preview?.scrollToLine(line);
    else {
      editor?.scrollToLine(line);
      // Le clic dans le plan laisse le focus sur son bouton : sans ce rappel,
      // PageUp/PageDown continueraient de défiler le plan au lieu du texte.
      editor?.focus();
      if (app.syncScroll) preview?.scrollToLine(line);
    }
  }

  /* ---------- presse-papier ---------- */
  async function copySelection() {
    const text = editor?.selectedText() ?? "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      error = String(e);
    }
  }

  async function cutSelection() {
    const text = editor?.selectedText() ?? "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      editor?.replaceSelection("");
    } catch (e) {
      error = String(e);
    }
  }

  async function pasteClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) editor?.replaceSelection(text);
    } catch {
      error = "Lecture du presse-papier impossible — coller avec Ctrl+V.";
    }
  }

  /** Colle le presse-papier en le convertissant : le HTML (copié depuis une
      page web, un mail…) devient Markdown ; un presse-papier texte pur est
      collé tel quel. */
  async function pasteHtmlAsMarkdown() {
    try {
      const items = await navigator.clipboard.read();
      const htmlItem = items.find((i) => i.types.includes("text/html"));
      const blob = htmlItem ? await htmlItem.getType("text/html") : null;
      const html = blob ? await blob.text() : "";
      if (html.trim()) {
        editor?.replaceSelection(htmlToMarkdown(html));
      } else {
        const text = await navigator.clipboard.readText();
        if (text) editor?.replaceSelection(text);
      }
    } catch {
      error = "Lecture du presse-papier impossible — coller avec Ctrl+V.";
    }
  }

  /** Copie le document rendu en HTML : un traitement de texte ou un mail le
      reçoivent mis en forme ; un éditeur de texte reçoit la source Markdown. */
  async function copyMarkdownAsHtml() {
    const doc = app.active;
    const html = app.rendered?.html ?? "";
    if (!doc || !html) return;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([doc.content], { type: "text/plain" }),
        }),
      ]);
    } catch {
      // WebView2 refusant le type text/html : le HTML brut reste utile.
      try {
        await navigator.clipboard.writeText(html);
      } catch (e) {
        error = String(e);
      }
    }
  }

  /* ---------- raccourcis ---------- */
  function onKeydown(e: KeyboardEvent) {
    // La palette capture tout quand elle est ouverte : ses flèches, son Entrée
    // et son Échap ne doivent pas déclencher les raccourcis de l'app (sinon
    // Échap dans le Zen quitterait le mode au lieu de fermer la palette).
    if (app.paletteOpen) return;

    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === "ArrowDown") stepFile(1);
      else if (e.key === "ArrowUp") stepFile(-1);
      else return;
      e.preventDefault();
      return;
    }

    const ctrl = e.ctrlKey || e.metaKey;
    if (!ctrl) {
      // F5 rechargerait la webview (accélérateur WebView2) et ferait perdre
      // l'état en mémoire, documents non enregistrés compris. On avale.
      if (e.key === "F5") {
        e.preventDefault();
        return;
      }
      // F12 ouvre les outils de développement (commande sans effet en
      // release) : le menu natif, leur ancienne porte d'entrée, est désactivé
      // partout — sinon son « Actualiser » recharge la webview et fait perdre
      // l'état en mémoire, exactement ce que F5 évite.
      if (e.key === "F12") {
        e.preventDefault();
        openDevtools().catch(() => {});
        return;
      }
      // Échap ferme d'abord la recherche ouverte (depuis l'éditeur ; depuis le
      // panneau, celui-ci ferme aussi et ce garde devient un no-op).
      if (e.key === "Escape" && findOpen) {
        e.preventDefault();
        closeFind();
        return;
      }
      // Échap ferme d'abord les paramètres : sinon on sortirait du Zen sans
      // même voir le panneau se fermer.
      if (e.key === "Escape" && app.mode === "zen" && !app.settingsOpen) app.mode = "split";
      return;
    }

    switch (e.key) {
      case "1":
        app.mode = "read";
        break;
      case "2":
        app.mode = "split";
        break;
      case "3":
        app.mode = "zen";
        break;
      case "b":
        app.sidebarVisible = !app.sidebarVisible;
        break;
      case "s":
        save();
        break;
      // Avec Maj enfoncée, `key` est la lettre en capitale.
      case "S":
        saveAs();
        break;
      case "o":
        openFile();
        break;
      case "k":
        app.paletteOpen = true;
        break;
      // WebView2 traite Ctrl+R et Ctrl+Shift+R comme un navigateur :
      // recharger la page effacerait l'état en mémoire. On avale (pareil
      // pour Ctrl+F5 dans le cas "F5" ci-dessous).
      case "r":
      case "R":
        break;
      case "F5":
        break;
      case "h":
        openFind();
        break;
      case "n":
        newDocument();
        break;
      case "w":
        if (app.active) closeTabs("one", app.activeIndex);
        break;
      case ",":
        app.settingsOpen = !app.settingsOpen;
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  /* Le menu contextuel du webview (Retour, Actualiser, Inspecter) est
     désactivé PARTOUT, dev compris : son « Actualiser » recharge la page et
     fait perdre l'état en mémoire, documents non enregistrés compris — en
     dev comme en release. Chaque mode se voit servir le menu de l'app :
     presse-papiers (où il y a un éditeur), enregistrement, puis les DEUX
     AUTRES modes comme destinations. Les outils de développement restent
     accessibles en dev via F12. */
  let ctxMenu = $state<{
    x: number;
    y: number;
    mode: Mode;
    inEditor: boolean;
    canCut: boolean;
    canCopy: boolean;
    copyText: string;
  } | null>(null);

  const ctxMenuItems = $derived.by((): MenuItem[] => {
    const m = ctxMenu;
    if (!m) return [];
    const editing = m.mode !== "read";
    const items: MenuItem[] = [];
    if (editing && m.inEditor) {
      // Éditeur : sélection de CodeMirror, pas celle du document.
      items.push(
        { label: "Couper", keys: "Ctrl+X", disabled: !m.canCut, run: () => editAction("cut") },
        { label: "Copier", keys: "Ctrl+C", disabled: !m.canCopy, run: () => editAction("copy") },
        { label: "Coller", keys: "Ctrl+V", run: () => editAction("paste") },
      );
    } else if (m.canCopy) {
      items.push({
        label: "Copier",
        keys: "Ctrl+C",
        run: () => navigator.clipboard.writeText(m.copyText).catch(() => {}),
      });
    }
    items.push(
      {
        label: "Enregistrer",
        keys: "Ctrl+S",
        separatorBefore: items.length > 0,
        disabled: !app.dirty,
        run: save,
      },
      { label: "Enregistrer sous…", keys: "Ctrl+Shift+S", run: saveAs },
    );
    // Les deux AUTRES modes : le mode courant n'a rien à chercher ici.
    const sep = true;
    if (m.mode === "zen") {
      items.push(
        { label: "Mode Lecture", keys: "Ctrl+1", separatorBefore: sep, run: () => (app.mode = "read") },
        { label: "Mode Split", keys: "Ctrl+2", run: () => (app.mode = "split") },
      );
    } else if (m.mode === "read") {
      items.push(
        { label: "Mode Split", keys: "Ctrl+2", separatorBefore: sep, run: () => leaveRead("split") },
        { label: "Mode Zen", keys: "Ctrl+3", run: () => leaveRead("zen") },
      );
    } else {
      items.push(
        { label: "Mode Lecture", keys: "Ctrl+1", separatorBefore: sep, run: () => void leaveToRead() },
        { label: "Mode Zen", keys: "Ctrl+3", run: () => (app.mode = "zen") },
      );
    }
    return items;
  });

  /** Offset UTF-16 du début d'une ligne (1-based) dans un contenu. Sert à
      reposer le curseur à la position de lecture en quittant le mode
      Lecture : on n'a que la ligne (mesurée sur l'aperçu), pas d'éditeur. */
  function lineStartOffset(content: string, line: number): number {
    let pos = 0;
    let n = 1;
    while (n < line) {
      const i = content.indexOf("\n", pos);
      if (i < 0) break;
      pos = i + 1;
      n++;
    }
    return pos;
  }

  /** Quitter le mode Lecture vers un mode édition : le curseur reprend la
      position de lecture courante, pas celle où l'édition s'était arrêtée. */
  function leaveRead(mode: "split" | "zen") {
    const doc = app.active;
    if (doc) doc.cursorPos = lineStartOffset(doc.content, app.cursorLine);
    app.mode = mode;
  }

  /** Quitter le mode Split vers la Lecture : l'aperçu du mode Lecture
      remonte en haut à son montage — on le ramène à la ligne courante pour
      garder le fil de lecture. */
  async function leaveToRead() {
    const line = app.cursorLine;
    app.mode = "read";
    await new Promise(requestAnimationFrame);
    preview?.scrollToLine(line);
  }

  function onContextMenu(e: MouseEvent) {
    // Un composant a déjà réclamé l'événement (menu d'onglet, par ex.) :
    // le handler de la cible tourne AVANT celui de la fenêtre (bubulle), et
    // il marque son passage avec preventDefault.
    if (e.defaultPrevented) return;
    const el = e.target as HTMLElement | null;
    if (!app.active) {
      // Écran d'accueil : le menu système du webview n'a rien à faire ici.
      e.preventDefault();
      return;
    }
    e.preventDefault();
    const inEditor = !!el?.closest(".cm-editor");
    // Curseur posé au point cliqué (Zen et Split, dans l'éditeur) : c'est là
    // que l'on atterrit en quittant le mode. En Zen, tout le fond porte le
    // geste, pas seulement la zone de texte.
    if (app.mode === "zen") {
      const pos = editor?.posAtCoords(e.clientX, e.clientY);
      if (pos != null) app.active.cursorPos = pos;
    } else if (inEditor) {
      const pos = editor?.posAtCoords(e.clientX, e.clientY);
      if (pos != null) editor?.placeCursor(pos);
    }
    // Sélection snapshotée à l'ouverture : dans l'éditeur, c'est celle de
    // CodeMirror, ailleurs celle du document.
    const copyText = inEditor
      ? (editor?.selectedText() ?? "")
      : (window.getSelection()?.toString() ?? "");
    ctxMenu = {
      x: e.clientX,
      y: e.clientY,
      mode: app.mode,
      inEditor,
      canCut: inEditor && !!copyText,
      canCopy: !!copyText,
      copyText,
    };
  }
</script>

<svelte:window onkeydown={onKeydown} oncontextmenu={onContextMenu} onfocus={onWindowFocus} />

<div
  class="app"
  class:zen={app.mode === "zen" && !!app.active}
  style:--editor-size="{app.editorSize}px"
  style:--w-sidebar="{app.sidebarWidth}px"
  style:--w-toc="{app.tocWidth}px"
>
  {#if !app.active}
    <!-- Aucun document : écran d'accueil, sans onglet fantôme. La barre de
         dossiers reste là si un dossier est ouvert, pour choisir un fichier. -->
    <TitleBar
      onNew={newDocument}
      onCloseTab={(i) => closeTabs("one", i)}
      onTabMenu={(index, x, y) => (menu = { index, x, y })}
      menuEntries={menuBarEntries}
      menusVisible={appMenu !== null}
      onMenu={openAppMenu}
      onMenuHover={hoverAppMenu}
    />
    <div class="body">
      {#if app.sidebarVisible}
        <Sidebar
          onOpenFolder={openFolder}
          onOpenPath={openPath}
          onOpenResult={openSearchResult}
          onFileMenu={openFileMenu}
          onGoto={gotoLine}
          onRefresh={refreshNow}
        />
      {/if}
      <EmptyState
        onOpenFolder={openFolder}
        onOpenFile={openFile}
        onNew={newDocument}
        onDiscover={() => app.openWelcome()}
      />
    </div>
  {:else if app.mode === "zen"}
    <!-- Décalé quand la barre de dossiers est visible, sinon elle passe dessous. -->
    <div
      class="zen-name"
      style:left={app.sidebarVisible ? "calc(var(--w-sidebar) + 26px)" : "26px"}
    >
      {#if app.dirty}<span class="zen-dot"></span>{/if}
      <span>{app.active?.path || app.active?.name}</span>
    </div>
    <div class="zen-tools">
      <!-- Le Zen n'a pas de titlebar : sans ce bouton, la barre de dossiers
           masquée ne serait rattrapable qu'au clavier ici aussi. -->
      <button
        class="icon-btn"
        onclick={() => (app.sidebarVisible = !app.sidebarVisible)}
        aria-pressed={app.sidebarVisible}
        title="Barre de dossiers — Ctrl+B"
      >
        <Icon name="sidebar" size={16} width={1.4} />
      </button>
      <button
        class="icon-btn"
        onclick={() => (app.theme = app.theme === "dark" ? "light" : "dark")}
        title="Thème clair / sombre"
      >
        <Icon name={app.theme === "dark" ? "moon" : "sun"} size={16} />
      </button>
      <button class="zen-exit" onclick={() => (app.mode = "split")}>
        <Icon name="zen-exit" size={15} />
        <span>Quitter</span>
        <span class="kbd">Esc</span>
      </button>
    </div>

    <!-- Formatage accessible en Zen aussi, sans casser l'épuration : une
         pilule discrète en haut, centrée, qui réutilise les mêmes actions. -->
    <div class="zen-bar">
      <FormatButtons onFormat={format} />
    </div>

    <div class="body">
      {#if app.sidebarVisible}
        <Sidebar
          onOpenFolder={openFolder}
          onOpenPath={openPath}
          onOpenResult={openSearchResult}
          onFileMenu={openFileMenu}
          onGoto={gotoLine}
          onRefresh={refreshNow}
        />
      {/if}
      <div class="zen-column">
        <Editor bind:this={editor} />
      </div>
    </div>

    <div class="zen-pill">
      <strong>{new Intl.NumberFormat("fr-FR").format(app.rendered?.words ?? 0)} mots</strong>
      <span class="pipe"></span>
      <span>{app.rendered?.reading_minutes ?? 0} min de lecture</span>
      <span class="pipe"></span>
      <span>Ln {app.cursorLine}</span>
    </div>
  {:else}
    <TitleBar
      onNew={newDocument}
      onCloseTab={(i) => closeTabs("one", i)}
      onTabMenu={(index, x, y) => (menu = { index, x, y })}
      menuEntries={menuBarEntries}
      menusVisible={appMenu !== null}
      onMenu={openAppMenu}
      onMenuHover={hoverAppMenu}
    />

    {#if app.mode === "read"}
      <ReadingBar
        {canBack}
        {canForward}
        onBack={goBack}
        onForward={goForward}
        {canPrevFile}
        {canNextFile}
        onPrevFile={() => stepFile(-1)}
        onNextFile={() => stepFile(1)}
      />
      <div class="body">
        {#if app.sidebarVisible}
          <!-- Le plan vit dans le rail « Sur cette page » en Lecture : la
               sidebar n'affiche que l'arborescence, jamais les deux. -->
          <Sidebar
            onOpenFolder={openFolder}
            onOpenPath={openPath}
            onOpenResult={openSearchResult}
            onFileMenu={openFileMenu}
            onGoto={gotoLine}
            onRefresh={refreshNow}
            withOutline={false}
          />
        {/if}
        {#if app.tocCollapsed}
          <!-- Rail replié : pas de délimitation — le document reprend toute la
               largeur et rien ne vient couper la lecture. Le bouton de retour
               est volontairement discret (faible opacité, pleine au survol) et
               aligné sur la rangée des icônes d'en-tête (38 px). -->
          <div class="toc-strip">
            <button
              class="icon-btn small toc-reopen"
              onclick={() => (app.tocCollapsed = false)}
              title="Afficher le plan"
            >
              <Icon name="toc-expand" size={14} width={1.4} />
            </button>
          </div>
        {:else}
          <div class="toc-wrap">
            <div
              class="toc-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="Largeur de « Sur cette page »"
              onpointerdown={startTocDrag}
            ></div>
            <Outline onGoto={gotoLine} variant="rail" activeLine={app.cursorLine} />
          </div>
        {/if}
        <Preview bind:this={preview} variant="read" onScrollLine={fromReadScroll} onLink={handleLink} />
      </div>
    {:else}
      <Toolbar
        onOpenFolder={openFolder}
        onOpenFile={openFile}
        onSave={save}
        onFormat={format}
        onEditAction={editAction}
      />
      {#if findOpen}
        <FindPanel
          bind:this={findPanel}
          query={findQuery}
          replacement={findReplacement}
          caseSensitive={findCase}
          wholeWord={findWord}
          current={findCurrent}
          total={findMatches.length}
          onQueryChange={(v) => (findQuery = v)}
          onReplacementChange={(v) => (findReplacement = v)}
          onToggleCase={() => (findCase = !findCase)}
          onToggleWord={() => (findWord = !findWord)}
          onNext={nextFind}
          onPrev={prevFind}
          onReplace={replaceFind}
          onReplaceAll={replaceAllFind}
          onClose={closeFind}
        />
      {/if}
      <div class="body">
        {#if app.sidebarVisible}
          <Sidebar
            onOpenFolder={openFolder}
            onOpenPath={openPath}
            onOpenResult={openSearchResult}
            onFileMenu={openFileMenu}
            onGoto={gotoLine}
            onRefresh={refreshNow}
          />
        {/if}
        <!-- Zone commune éditeur+aperçu : c'est elle qui sert de référence de
             mesure au drag du splitter, barre de dossiers présente ou non. -->
        <div class="split-area" bind:this={splitAreaEl}>
          <div class="editor-col" style:flex-basis="{app.splitRatio * 100}%">
            <!-- Fil d'Ariane : un fichier ouvert hors du dossier en cours ne
                 laissait aucune trace de son emplacement. Le bouton révèle le
                 fichier dans l'arborescence (ou charge son dossier parent). -->
            <div class="crumbs">
              <Icon name="file" size={12} width={1.4} />
              <button
                class="crumb-path"
                disabled={!app.active?.path}
                onclick={() => copyActiveFilePath()}
                oncontextmenu={(e) => {
                  const path = app.active?.path;
                  if (!path) return;
                  e.preventDefault();
                  openPathMenu(path, e.clientX, e.clientY);
                }}
                title="Copier le chemin absolu — clic droit pour le chemin relatif"
              >
                {app.active?.path || app.active?.name}
              </button>
              {#if app.active?.path}
                <button
                  class="icon-btn small"
                  onclick={() => void revealActiveInSidebar()}
                  title="Révéler dans la barre latérale"
                >
                  <Icon name="locate" size={13} width={1.4} />
                </button>
              {/if}
            </div>
            <Editor bind:this={editor} onScrollLine={fromEditor} onSelect={fromEditorSelect} />
          </div>
          <div
            class="splitter"
            role="separator"
            aria-orientation="vertical"
            aria-label="Répartition éditeur / aperçu"
            onpointerdown={startSplitDrag}
          ></div>
          <Preview
            bind:this={preview}
            variant="split"
            onScrollLine={fromPreview}
            onLink={handleLink}
          />
        </div>
      </div>
    {/if}
  {/if}

  <!-- Barre d'état globale : écran d'accueil et modes classiques, jamais en
       Zen (qui garde ses outils propres dans son coin). -->
  {#if !(app.mode === "zen" && !!app.active)}
    <StatusBar />
  {/if}

  <ResizeEdges />

  {#if menu}
    <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => (menu = null)} />
  {/if}

  {#if ctxMenu}
    <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenuItems} onClose={() => (ctxMenu = null)} />
  {/if}

  {#if fileMenu}
    <ContextMenu
      x={fileMenu.x}
      y={fileMenu.y}
      items={fileMenuItems}
      onClose={() => (fileMenu = null)}
    />
  {/if}

  {#if appMenu}
    <ContextMenu
      x={appMenu.x}
      y={appMenu.y}
      items={appMenus[appMenu.label] ?? []}
      onClose={() => (appMenu = null)}
    />
  {/if}

  {#if app.settingsOpen}
    <SettingsPanel onClose={() => (app.settingsOpen = false)} onReveal={revealConfig} />
  {/if}

  {#if app.paletteOpen}
    <CommandPalette
      commands={paletteCommands}
      onClose={() => (app.paletteOpen = false)}
      onOpenPath={(path, newTab) => openPath(path, { newTab })}
    />
  {/if}

  {#if error}
    <div class="error" role="alert">
      <span>{error}</span>
      <button class="icon-btn" onclick={() => (error = "")} aria-label="Fermer">
        <Icon name="close" size={13} />
      </button>
    </div>
  {/if}
</div>

<style>
  .app {
    height: 100vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    position: relative;
  }
  .app.zen {
    background: radial-gradient(120% 100% at 50% -20%, #24252c 0%, #1b1c20 55%, #17181a 100%);
  }
  :global(:root[data-theme="light"]) .app.zen {
    background: radial-gradient(120% 100% at 50% -20%, #fdfdfe 0%, #f4f4f7 55%, #eceef1 100%);
  }

  .body {
    flex: 1;
    display: flex;
    min-height: 0;
  }

  .split-area {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
  }

  /* Zone de saisie généreuse (7 px) autour d'une ligne visible de 1 px au
     survol : le curseur col-resize n'était jusqu'ici qu'une promesse. */
  .splitter {
    width: 7px;
    flex-shrink: 0;
    cursor: col-resize;
    position: relative;
    z-index: 2;
  }
  .splitter::after {
    content: "";
    position: absolute;
    top: 0;
    left: 3px;
    width: 1px;
    height: 100%;
    background: var(--border-strong);
    transition: background 120ms ease;
  }
  .splitter:hover::after,
  .splitter:active::after {
    background: var(--accent);
  }

  /* ---------- rail « Sur cette page » (mode Lecture) ---------- */
  .toc-wrap {
    display: flex;
    flex-shrink: 0;
    min-height: 0;
  }
  .toc-handle {
    width: 6px;
    flex-shrink: 0;
    cursor: col-resize;
    position: relative;
    z-index: 2;
  }
  .toc-handle::after {
    content: "";
    position: absolute;
    top: 0;
    left: 3px;
    width: 1px;
    height: 100%;
    background: var(--border-strong);
    opacity: 0;
    transition: opacity 120ms ease;
  }
  .toc-handle:hover::after,
  .toc-handle:active::after {
    opacity: 1;
  }
  /* Rail replié : simple emplacement pour le bouton de retour, sans bordure
     ni fond — rien qui vienne couper la lecture. */
  .toc-strip {
    flex-shrink: 0;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    /* Aligné sur la rangée d'en-tête (38 px) avec un bouton de 22 px. */
    padding-top: 8px;
    width: 34px;
  }
  .toc-reopen {
    color: var(--fg-4);
    opacity: 0.45;
    transition:
      opacity 150ms ease,
      background 150ms ease;
  }
  .toc-reopen:hover {
    opacity: 1;
  }

  /* La colonne éditeur embarque son fil d'Ariane : la barre ne porte que sur
     l'éditeur, pas sur la barre latérale ni l'aperçu. Le ratio vient de
     flex-basis (posé en inline depuis splitRatio) : grow/shrink à 0 pour que
     le drag du splitter soit la seule source de vérité. */
  .editor-col {
    flex: 0 0 auto;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .crumbs {
    height: 30px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 0 8px 0 14px;
    border-bottom: 1px solid var(--border);
    color: var(--fg-3);
    font-size: 11.5px;
    background: color-mix(in oklab, var(--surface-editor) 40%, transparent);
  }
  .crumb-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    /* Tronque le début (la racine) plutôt que la fin : c'est la fin qui
       situe le fichier. Le survol donne le chemin complet. */
    direction: rtl;
    text-align: left;
    font-family: var(--font-mono, monospace);
  }
  .crumb-path:hover:not(:disabled) {
    color: var(--fg-1);
  }
  .crumb-path:disabled {
    cursor: default;
  }
  .crumbs .icon-btn.small {
    width: 22px;
    height: 22px;
    border-radius: var(--r-sm);
  }

  /* ---------- Zen ---------- */
  .zen-name {
    position: absolute;
    top: 24px;
    left: 26px;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    font-weight: 450;
    color: var(--fg-4);
    letter-spacing: 0.01em;
    z-index: 3;
  }
  .zen-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent-2);
  }
  .zen-tools {
    position: absolute;
    top: 18px;
    right: 22px;
    display: flex;
    align-items: center;
    gap: 4px;
    z-index: 3;
  }
  .zen-exit {
    height: 30px;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 0 10px;
    border-radius: var(--r-lg);
    background: var(--chip);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: 11.5px;
    font-weight: 500;
    color: var(--fg-2);
  }
  .zen-exit:hover {
    color: var(--fg-1);
    background: var(--hover);
  }

  /* Pilule de formatage du Zen : centrée en haut, tient dans le décor sans
     réintroduire de barre complète. */
  .zen-bar {
    position: absolute;
    top: 14px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: var(--r-xl);
    background: var(--chip);
    box-shadow: inset 0 0 0 1px var(--border);
    z-index: 3;
  }

  .zen-column {
    flex: 1;
    display: flex;
    justify-content: center;
    min-height: 0;
    padding-top: 60px;
  }
  .zen-column :global(.editor) {
    flex: 0 1 780px;
    background: transparent;
  }
  .zen-column :global(.cm-editor) {
    background: transparent;
  }
  .zen-column :global(.cm-activeLine) {
    background: transparent;
    box-shadow: none;
  }

  .zen-pill {
    position: absolute;
    bottom: 30px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 14px;
    height: 32px;
    padding: 0 15px;
    border-radius: var(--r-xl);
    background: var(--chip);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: 11.5px;
    color: var(--fg-3);
    z-index: 3;
  }
  .zen-pill strong {
    font-weight: 500;
    color: var(--fg-2);
  }
  .pipe {
    width: 1px;
    height: 13px;
    background: var(--border-strong);
  }

  .error {
    position: absolute;
    bottom: 44px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 12px;
    max-width: 70%;
    padding: 10px 10px 10px 16px;
    border-radius: var(--r-xl);
    background: var(--surface-raised);
    box-shadow:
      0 0 0 1px var(--border-strong),
      0 12px 34px rgb(0 0 0 / 0.4);
    font-size: 12.5px;
    color: var(--fg-1);
    z-index: 5;
  }
</style>
