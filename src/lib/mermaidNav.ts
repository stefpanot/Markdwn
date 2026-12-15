/** Navigation pan/zoom/ajuster pour chaque diagramme Mermaid rendu.
 *
 * Le SVG vit dans un porteur `.mnav` transformé (translate + scale, origine
 * 0 0), recadré par son conteneur. Le déplacement se fait DIRECTEMENT au
 * glisser, dans les deux axes : aucun mode « main » à activer. La hauteur du
 * conteneur est bornée à environ 70 % de la fenêtre ; un diagramme haut peut
 * donc être exploré sans agrandir démesurément le document.
 *
 * - Ajuster / − / pourcentage / + / Agrandir ;
 * - Ctrl + molette : zoom ancré sur le curseur ;
 * - Maj + molette : déplacement horizontal ;
 * - double-clic : ajuster / 100 % ;
 * - flèches : déplacement, 0 : ajuster, +/− : zoom, Échap : quitter l'agrandi.
 * En mode agrandi, la molette déplace aussi verticalement le diagramme.
 */

interface ViewState {
  natW: number;
  natH: number;
  scale: number;
  /** Translation dans le viewport, bornée pour ne pas perdre le contenu. */
  px: number;
  py: number;
  /** Le scale suit les redimensionnements du conteneur. */
  fit: boolean;
  /** Le diagramme occupe presque toute la fenêtre. */
  expanded: boolean;
}

const MIN_SCALE = 0.1;
const MAX_SCALE = 6;
const PAN_STEP = 60;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Translation maximale sur un axe. Centré par apply() quand il n'y a pas
    de débordement ; sinon on conserve toujours un bord du diagramme visible. */
function clampOffset(offset: number, content: number, viewport: number): number {
  const overflow = content - viewport;
  return overflow > 0 ? clamp(offset, -overflow, 0) : 0;
}

/** Hauteur de travail hors mode agrandi. Le transform ne participant pas à
    la mise en page, cette hauteur doit être portée explicitement par host. */
function inlineHeight(host: HTMLElement, st: ViewState): number {
  const max = Math.max(280, window.innerHeight * 0.7);
  return Math.ceil(Math.min(st.natH * st.scale, max));
}

function offset(content: number, viewport: number): number {
  return Math.max(0, (viewport - content) / 2);
}

export function enhanceMermaidDiagram(host: HTMLElement): void {
  if (host.dataset.nav) return;
  const svg = host.querySelector("svg");
  if (!svg) return;
  host.dataset.nav = "1";
  host.tabIndex = 0;
  host.setAttribute(
    "aria-label",
    "Diagramme Mermaid interactif. Glisser pour déplacer, Contrôle et molette pour zoomer.",
  );

  // Porteur transformé autour du SVG.
  const view = document.createElement("div");
  view.className = "mnav";
  view.append(...Array.from(host.childNodes));
  host.append(view);

  // Taille naturelle : les attributs width/height sont en px (useMaxWidth
  // false) ; repli sur le viewBox puis sur la mesure layout.
  const vb = svg.viewBox?.baseVal;
  const st: ViewState = {
    natW: parseFloat(svg.getAttribute("width") ?? "") || (vb && vb.width) || svg.clientWidth || 1,
    natH: parseFloat(svg.getAttribute("height") ?? "") || (vb && vb.height) || svg.clientHeight || 1,
    scale: 1,
    px: 0,
    py: 0,
    fit: false,
    expanded: false,
  };

  /** Recalcule le transform, les dimensions du viewport et l'indicateur. */
  function apply(): void {
    if (!st.expanded) {
      const height = `${inlineHeight(host, st)}px`;
      if (host.style.height !== height) host.style.height = height;
    } else if (host.style.height) {
      // En agrandi, inset + height:auto laissent le viewport occuper l'écran.
      host.style.height = "";
    }

    const availW = host.clientWidth;
    const availH = host.clientHeight;
    st.px = clampOffset(st.px, st.natW * st.scale, availW);
    st.py = clampOffset(st.py, st.natH * st.scale, availH);
    const ox = offset(st.natW * st.scale, availW);
    const oy = offset(st.natH * st.scale, availH);
    view.style.transform = `translate(${ox + st.px}px, ${oy + st.py}px) scale(${st.scale})`;
    pct.textContent = `${Math.round(st.scale * 100)}%`;
    host.classList.toggle("fitted", st.fit);
    host.classList.toggle("expanded", st.expanded);
    btnFit.classList.toggle("on", st.fit);
    btnFit.setAttribute("aria-pressed", String(st.fit));
  }

  /** Ajuster tient dans la largeur ; en agrandi, dans les deux dimensions. */
  function fitScale(): number {
    const byWidth = host.clientWidth / st.natW;
    const byHeight = st.expanded ? host.clientHeight / st.natH : Infinity;
    return Math.min(1, byWidth, byHeight);
  }

  function leaveFit(): void {
    st.fit = false;
    btnFit.classList.remove("on");
    btnFit.setAttribute("aria-pressed", "false");
  }

  function resetPan(): void {
    st.px = 0;
    st.py = 0;
  }

  /** Zoom ancré sur un point du viewport : le point sous le curseur ne bouge
      pas. Les offsets sont recalculés avec la NOUVELLE échelle, y compris la
      hauteur bornée qui peut changer au cours du zoom. */
  function zoomAt(cx: number, cy: number, factor: number): void {
    const oldW = host.clientWidth;
    const oldH = host.clientHeight;
    const contentX = (cx - offset(st.natW * st.scale, oldW) - st.px) / st.scale;
    const contentY = (cy - offset(st.natH * st.scale, oldH) - st.py) / st.scale;
    const next = clamp(st.scale * factor, MIN_SCALE, MAX_SCALE);
    if (next === st.scale) return;

    st.scale = next;
    leaveFit();
    const nextH = st.expanded ? oldH : inlineHeight(host, st);
    st.px = cx - offset(st.natW * next, oldW) - contentX * next;
    st.py = cy - offset(st.natH * next, nextH) - contentY * next;
    apply();
  }

  function zoomBy(factor: number): void {
    zoomAt(host.clientWidth / 2, host.clientHeight / 2, factor);
  }

  function toggleFit(): void {
    st.fit = !st.fit;
    resetPan();
    st.scale = st.fit ? fitScale() : 1;
    apply();
  }

  function updateExpandButton(): void {
    const label = st.expanded ? "Quitter le plein écran (Échap)" : "Afficher en plein écran";
    // Quatre coins, le vocabulaire plein écran standard déjà utilisé par Zen.
    const d = st.expanded
      ? "M2.6 6.4V2.8h3.6M13.4 6.4V2.8H9.8M13.4 9.6v3.6H9.8M2.6 9.6v3.6h3.6"
      : "M6.2 2.8H2.8v3.4M9.8 2.8h3.4v3.4M9.8 13.2h3.4V9.8M6.2 13.2H2.8V9.8";
    btnExpand.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
    btnExpand.title = label;
    btnExpand.setAttribute("aria-label", label);
    btnExpand.setAttribute("aria-pressed", String(st.expanded));
  }

  function toggleExpanded(): void {
    st.expanded = !st.expanded;
    st.fit = true;
    resetPan();
    if (st.expanded) host.style.height = "";
    st.scale = 1;
    // La classe doit être posée AVANT fitScale : en agrandi, les dimensions
    // viennent de inset et non plus de la hauteur inline du document.
    host.classList.toggle("expanded", st.expanded);
    st.scale = fitScale();
    updateExpandButton();
    apply();
    host.focus();
  }

  // Barre d'outils.
  const bar = document.createElement("div");
  bar.className = "mtoolbar";
  bar.setAttribute("aria-label", "Navigation du diagramme");
  const mkBtn = (label: string, title: string, onClick: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    bar.append(b);
    return b;
  };
  const btnFit = mkBtn("Ajuster", "Ajuster au viewport (double-clic, touche 0)", toggleFit);
  btnFit.setAttribute("aria-pressed", "false");
  mkBtn("−", "Zoom arrière", () => zoomBy(1 / 1.25));
  const pct = document.createElement("button");
  pct.type = "button";
  pct.className = "mpct";
  pct.title = "Revenir à 100 %";
  pct.addEventListener("click", (e) => {
    e.stopPropagation();
    leaveFit();
    st.scale = 1;
    resetPan();
    apply();
  });
  bar.append(pct);
  mkBtn("+", "Zoom avant", () => zoomBy(1.25));
  const btnExpand = mkBtn("", "Afficher en plein écran", toggleExpanded);
  btnExpand.classList.add("micon");
  updateExpandButton();
  host.append(bar);

  // État initial : ajuster si (et seulement si) le diagramme déborde.
  if (st.natW > host.clientWidth + 4) {
    st.fit = true;
    st.scale = fitScale();
  }
  apply();

  // Molette : Ctrl = zoom ancré, Maj = déplacement horizontal. Hors agrandi,
  // la molette ordinaire continue de faire défiler le document.
  host.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        const rect = host.getBoundingClientRect();
        zoomAt(
          e.clientX - rect.left,
          e.clientY - rect.top,
          Math.pow(1.2, -e.deltaY / 100),
        );
        return;
      }

      const horizontal = e.shiftKey;
      const vertical = st.expanded && !horizontal;
      if (!horizontal && !vertical) return;
      const beforeX = st.px;
      const beforeY = st.py;
      if (horizontal) st.px -= e.deltaX || e.deltaY;
      if (vertical) {
        st.px -= e.deltaX;
        st.py -= e.deltaY;
      }
      apply();
      // Ne bloque le défilement du document que si le diagramme a réellement
      // bougé : à une extrémité, la molette peut conserver son comportement.
      if (st.px !== beforeX || st.py !== beforeY) e.preventDefault();
    },
    { passive: false },
  );

  // Double-clic : bascule ajuster / 100 %.
  view.addEventListener("dblclick", (e) => {
    e.preventDefault();
    toggleFit();
  });

  /* Glisser direct, sans mode main. Le seuil de 4 px préserve le clic sur un
     éventuel lien du SVG ; après un vrai déplacement, le click de relâchement
     est avalé pour ne pas activer ce lien accidentellement. */
  let suppressClick = false;
  view.addEventListener(
    "click",
    (e) => {
      if (!suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
  view.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let lastX = startX;
    let lastY = startY;
    let dragging = false;
    view.setPointerCapture(e.pointerId);

    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - lastX;
      const dy = ev.clientY - lastY;
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
      if (!dragging) {
        dragging = true;
        suppressClick = true;
        view.classList.add("grabbing");
        host.classList.add("dragging");
      }
      ev.preventDefault();
      st.px += dx;
      st.py += dy;
      lastX = ev.clientX;
      lastY = ev.clientY;
      apply();
    };
    const up = (ev: PointerEvent) => {
      if (view.hasPointerCapture(ev.pointerId)) view.releasePointerCapture(ev.pointerId);
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", up);
      view.removeEventListener("pointercancel", up);
      view.classList.remove("grabbing");
      host.classList.remove("dragging");
      if (!dragging) suppressClick = false;
      // Le click natif suit pointerup dans la même tâche ; aucun click après
      // un pointercancel ou une capture perdue ne doit rester masqué.
      setTimeout(() => (suppressClick = false), 0);
    };
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", up);
    view.addEventListener("pointercancel", up);
  });

  // Clavier : les flèches déplacent le viewport, 0 ajuste, +/− zooment.
  host.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && st.expanded) {
      e.preventDefault();
      toggleExpanded();
    } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
      e.preventDefault();
      if (e.key === "ArrowLeft") st.px += PAN_STEP;
      if (e.key === "ArrowRight") st.px -= PAN_STEP;
      if (e.key === "ArrowUp") st.py += PAN_STEP;
      if (e.key === "ArrowDown") st.py -= PAN_STEP;
      apply();
    } else if (e.key === "0") {
      e.preventDefault();
      toggleFit();
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomBy(1.25);
    } else if (e.key === "-") {
      e.preventDefault();
      zoomBy(1 / 1.25);
    }
  });

  /* En mode ajusté, le scale suit les redimensionnements de la colonne ou de
     la fenêtre. L'écriture de height déclenche aussi cet observer : apply ne
     réécrit pas une hauteur identique, ce qui termine la boucle. */
  if (typeof ResizeObserver !== "undefined") {
    let previousW = 0;
    let previousH = 0;
    const ro = new ResizeObserver(() => {
      if (!host.isConnected) {
        ro.disconnect();
        return;
      }
      const w = host.clientWidth;
      const h = host.clientHeight;
      const changed = w !== previousW || h !== previousH;
      previousW = w;
      previousH = h;
      if (st.fit && changed) {
        st.scale = fitScale();
        apply();
      } else {
        // Un viewport agrandi/rétréci peut simplement rendre le pan courant
        // invalide : on le borne même hors mode ajusté.
        apply();
      }
    });
    ro.observe(host);
  }
}
