import { LutRenderer } from "./lut-renderer.js";
import { colorSpace, colorSpaceLabel, colorSpaceOptions } from "./color-spaces.js";
import { composeCube, composeUnrealStrip, downloadStripPng, downloadText, fetchCubeText, parseCube } from "./lut-io.js";
import { decodeImageFile } from "./image-loader.js";
import {
  beaconDownload, communityStatusUrl, getDownloadCount, getRatings,
  getSubmissionStatus, rateLut, reportLut, submitLut,
} from "./community-api.js";
import {
  SUBMISSION_COLOR_SPACES, SUBMISSION_CONFIDENCE,
  SUBMISSION_LICENSE_BASIS, SUBMISSION_TRANSFORM_CLASSES,
} from "./community-vocabularies.js";

const state = {
  catalog: null,
  imageId: null,
  query: "",
  sort: "recommended",
  previewOnly: true,
  facets: new Map(),
  visible: 60,
  compare: [],
  activeLut: null,
  customImages: [],
  lutInputOverrides: new Map(),
  lutOutputOverrides: new Map(),
  uploadedLut: null,
  communityMetrics: new Map(),
  communityMetricsPending: new Set(),
  submissionCube: null,
};

let lutRenderer = null;
let catalogRenderGeneration = 0;
let fullPreviewGeneration = 0;

const facetDefinitions = [
  ["transformClass", "Transform type", (lut) => [lut.transformClass]],
  ["license", "License", (lut) => [lut.license]],
  ["format", "Format", (lut) => [lut.format]],
  ["look", "Look & behavior", (lut) => lut.tags.filter((tag) => ["warm","cool","black-and-white","cinematic","vintage","subtle","moderate","strong","hdr","accessibility","simulation","correction"].includes(tag))],
  ["collection", "Collection", (lut) => [lut.collection]],
];

const els = Object.fromEntries([
  "imageRail","statLuts","statPreviews","statCollections","selectedReferenceImage","catalogTitle",
  "selectedReferenceMeta","searchInput","previewOnly","facetGroups","resultCount","methodLabel",
  "sortSelect","activeChips","lutGrid","emptyState","loadMore","clearFilters","emptyReset",
  "surpriseButton","filterPanel","filterScrim","openFilters","activeFilterCount","viewerDialog",
  "viewerClose","viewerOriginal","viewerAfter","viewerAfterWrap","wipeRange","viewerCollection",
  "viewerTitle","viewerBadges","viewerNotice","viewerMetadata","viewerSource","compareFromViewer",
  "compareTray","compareCount","compareNames","clearCompare","openCompare","compareDialog",
  "compareClose","compareGrid","uploadImageButton","imageUpload","imageColorSpace","imageColorSpaceHint","viewerCanvas","viewerOriginalCanvas",
  "viewerLutInputSpace","viewerLutOutputSpace","viewerDownloadInput","viewerDownloadOutput","downloadConvertedLut","downloadUnrealLut",
  "viewerCommunityStats","viewerRating","viewerRatingButtons","viewerRatingStatus",
  "reportFromViewer","reportForm","reportCategory","reportDetail","reportSubmit","reportCancel","reportStatus",
  "fullPreviewDialog","fullPreviewClose","fullPreviewFallback","fullPreviewCanvas","fullPreviewCollection",
  "fullPreviewTitle","fullPreviewReference","fullPreviewStatus",
  "converterFile","converterLutInput","converterLutOutput",
  "converterNewInput","converterNewOutput","converterSize","converterStatus","converterDownload","converterUnreal",
  "submissionForm","submissionFile","submissionPreflight","submissionTitleField","submissionAuthor",
  "submissionLicense","submissionLicenseBasis","submissionTransformClass","submissionConfidence",
  "submissionInputColorSpace","submissionOutputColorSpace","submissionAuthorUrl","submissionLicenseUrl",
  "submissionSource","submissionAssetUrl","submissionTags","submissionAttestation","submissionSubmit",
  "submissionStatus","submissionHistory","submissionHistoryList",
].map((id) => [id, document.getElementById(id)]));

const label = (value) => value
  .replaceAll("-", " ")
  .replace(/\b\w/g, (m) => m.toUpperCase())
  .replace("Cc0", "CC0")
  .replace("Clf", "CLF")
  .replace("Hdr", "HDR")
  .replace("Sdr", "SDR");
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));

function lutPipeline(lut, image = selectedImage()) {
  return {
    sourceSpace: image.colorSpace,
    lutInputSpace: state.lutInputOverrides.get(lut.id) || lut.inputColorSpace,
    lutOutputSpace: state.lutOutputOverrides.get(lut.id) || lut.outputColorSpace,
    displaySpace: "srgb",
  };
}

function pipelineReady(pipeline) {
  return [pipeline.sourceSpace, pipeline.lutInputSpace, pipeline.lutOutputSpace, pipeline.displaySpace]
    .every((id) => Boolean(colorSpace(id)));
}

function parseUrl() {
  const params = new URLSearchParams(location.search);
  state.imageId = params.get("image");
  state.query = params.get("q") || "";
  state.sort = params.get("sort") || "recommended";
  state.previewOnly = params.get("all") !== "1";
  for (const encoded of params.getAll("f")) {
    const [group, mode, ...valueParts] = encoded.split(":");
    const value = decodeURIComponent(valueParts.join(":"));
    if (!group || !mode || !value) continue;
    if (!state.facets.has(group)) state.facets.set(group, new Map());
    state.facets.get(group).set(value, mode);
  }
}

function syncUrl() {
  const params = new URLSearchParams();
  if (state.imageId && !isUploadedImageId(state.imageId)) params.set("image", state.imageId);
  if (state.query) params.set("q", state.query);
  if (state.sort !== "recommended") params.set("sort", state.sort);
  if (!state.previewOnly) params.set("all", "1");
  for (const [group, values] of state.facets) {
    for (const [value, mode] of values) params.append("f", `${group}:${mode}:${encodeURIComponent(value)}`);
  }
  history.replaceState(null, "", `${location.pathname}?${params.toString()}${location.hash}`);
}

function isUploadedImageId(id) {
  return String(id || "").startsWith("upload-");
}

function allImages() {
  return [...state.catalog.images, ...state.customImages];
}

function selectedImage() {
  return allImages().find((image) => image.id === state.imageId) || state.catalog.images[0];
}

function imageUrl(image) {
  return isUploadedImageId(image.id) ? image.proxy : `./${image.proxy}`;
}

function imageRenderSource(image) {
  return isUploadedImageId(image.id) ? image.element : imageUrl(image);
}

function setImage(id, scroll = true) {
  state.imageId = id;
  state.visible = 60;
  renderImages();
  renderSelectedReference();
  renderCatalog();
  syncUrl();
  if (scroll) document.getElementById("catalog").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderImages() {
  els.imageRail.innerHTML = allImages().map((image) => `
    <button class="image-card" role="listitem" data-image="${image.id}" aria-pressed="${image.id === state.imageId}">
      <img src="${imageUrl(image)}" alt="${escapeHtml(image.title)}" loading="lazy" />
      <span class="image-copy"><strong>${image.title}</strong><span>${image.subtitle}</span></span>
    </button>`).join("");
  els.imageRail.querySelectorAll("[data-image]").forEach((button) => {
    button.addEventListener("click", () => setImage(button.dataset.image));
  });
}

function renderSelectedReference() {
  const image = selectedImage();
  els.selectedReferenceImage.src = imageUrl(image);
  els.selectedReferenceImage.alt = image.title;
  els.catalogTitle.textContent = image.title;
  els.selectedReferenceMeta.textContent = `${image.encoding} · ${image.license} · ${image.tags.join(" · ")}`;
  els.imageColorSpace.value = image.colorSpace || "";
  els.imageColorSpaceHint.textContent = image.colorSpaceReason ||
    `Catalog metadata declares ${colorSpaceLabel(image.colorSpace)}. Change this if the reference was encoded differently.`;
  els.imageColorSpaceHint.dataset.confidence = image.colorSpaceConfidence || "declared";
}

async function useUploadedImages(files) {
  const queue = [...files].filter(Boolean);
  if (!queue.length) return;
  const originalLabel = els.uploadImageButton.textContent;
  els.uploadImageButton.disabled = true;
  els.uploadImageButton.textContent = `Reading ${queue.length} image${queue.length === 1 ? "" : "s"}…`;
  let lastUploadedId = null;
  const failures = [];
  try {
    for (const [index, file] of queue.entries()) {
      els.uploadImageButton.textContent = `Reading ${index + 1} / ${queue.length}…`;
      try {
        const decoded = await decodeImageFile(file);
        const id = `upload-${Date.now()}-${index}`;
        state.customImages.push({
          id,
          title: file.name,
          subtitle: `Your local ${decoded.format} · processed only in this browser`,
          proxy: decoded.proxy,
          element: decoded.source,
          displayElement: decoded.image,
          license: "Private local upload",
          tags: ["upload", "local", "client-rendered", decoded.format.toLowerCase()],
          encoding: `${decoded.format} · guessed ${colorSpaceLabel(decoded.guess.id)}`,
          colorSpace: decoded.guess.id,
          colorSpaceReason: `${decoded.guess.confidence === "embedded" ? "Embedded metadata" : "Automatic guess"}: ${decoded.guess.reason} Confirm or override this value.`,
          colorSpaceConfidence: decoded.guess.confidence,
        });
        lastUploadedId = id;
      } catch (error) {
        failures.push(`${file.name}: ${error.message}`);
      }
    }
    if (lastUploadedId) setImage(lastUploadedId);
    if (failures.length) alert(`LUTr could not decode ${failures.length} image${failures.length === 1 ? "" : "s"}.\n${failures.join("\n")}`);
  } finally {
    els.imageUpload.value = "";
    els.uploadImageButton.disabled = false;
    els.uploadImageButton.textContent = originalLabel;
  }
}

function facetState(group, value) {
  return state.facets.get(group)?.get(value) || "neutral";
}

function cycleFacet(group, value) {
  if (!state.facets.has(group)) state.facets.set(group, new Map());
  const values = state.facets.get(group);
  const current = values.get(value) || "neutral";
  const next = current === "neutral" ? "include" : current === "include" ? "exclude" : "neutral";
  if (next === "neutral") values.delete(value); else values.set(value, next);
  if (!values.size) state.facets.delete(group);
  state.visible = 60;
  renderAllFilterDependent();
}

function matchesText(lut) {
  if (!state.query.trim()) return true;
  const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = [lut.title, lut.collection, lut.transformClass, lut.format, lut.license, ...lut.tags].join(" ").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function matchesFacets(lut, omitGroup = null) {
  for (const [group, values] of state.facets) {
    if (group === omitGroup) continue;
    const def = facetDefinitions.find(([id]) => id === group);
    if (!def) continue;
    const lutValues = def[2](lut);
    const includes = [...values].filter(([, mode]) => mode === "include").map(([value]) => value);
    const excludes = [...values].filter(([, mode]) => mode === "exclude").map(([value]) => value);
    if (includes.length && !includes.some((value) => lutValues.includes(value))) return false;
    if (excludes.some((value) => lutValues.includes(value))) return false;
  }
  return true;
}

function baseFiltered(omitGroup = null) {
  return state.catalog.luts.filter((lut) =>
    (!state.previewOnly || lut.previewType) &&
    matchesText(lut) &&
    matchesFacets(lut, omitGroup)
  );
}

function sortedResults() {
  const results = baseFiltered();
  const licenseRank = { "CC0-1.0": 0, "Unlicense": 0, "MIT": 1, "BSD-3-Clause": 1, "CC-BY-4.0": 2, "CC-BY-SA-4.0": 3, "LGPL-3.0": 3, "GPL-3.0": 4 };
  const stable = (a, b) => a.id.localeCompare(b.id);
  const sorts = {
    name: (a,b) => a.title.localeCompare(b.title) || stable(a,b),
    collection: (a,b) => a.collection.localeCompare(b.collection) || a.title.localeCompare(b.title) || stable(a,b),
    documented: (a,b) => b.completeness - a.completeness || stable(a,b),
    license: (a,b) => (licenseRank[a.license] ?? 9) - (licenseRank[b.license] ?? 9) || stable(a,b),
    "intensity-asc": (a,b) => (a.intensity ?? 99) - (b.intensity ?? 99) || stable(a,b),
    "intensity-desc": (a,b) => (b.intensity ?? -1) - (a.intensity ?? -1) || stable(a,b),
    warm: (a,b) => (a.warmth ?? 99) - (b.warmth ?? 99) || stable(a,b),
    format: (a,b) => a.format.localeCompare(b.format) || a.title.localeCompare(b.title) || stable(a,b),
    recommended: (a,b) => Number(Boolean(b.previewType)) - Number(Boolean(a.previewType)) || b.completeness - a.completeness || a.collection.localeCompare(b.collection) || stable(a,b),
  };
  return results.sort(sorts[state.sort] || sorts.recommended);
}

function renderFacetGroups() {
  els.facetGroups.innerHTML = facetDefinitions.map(([id, title, getter], index) => {
    const candidates = baseFiltered(id);
    const counts = new Map();
    for (const lut of candidates) for (const value of getter(lut)) counts.set(value, (counts.get(value) || 0) + 1);
    const selectedValues = [...(state.facets.get(id)?.keys() || [])];
    const values = [...new Set([...selectedValues, ...counts.keys()])].sort((a,b) => (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b));
    return `<details class="facet-group" ${index < 3 ? "open" : ""}>
      <summary>${title}</summary>
      <div class="facet-options">${values.map((value) => {
        const mode = facetState(id, value);
        return `<button class="facet-option" data-group="${id}" data-value="${encodeURIComponent(value)}" data-state="${mode}">
          <span class="state-box">${mode === "include" ? "✓" : mode === "exclude" ? "−" : ""}</span>
          <span>${label(value)}</span><span class="count">${counts.get(value) || 0}</span>
        </button>`;
      }).join("")}</div>
    </details>`;
  }).join("");
  els.facetGroups.querySelectorAll(".facet-option").forEach((button) => {
    button.addEventListener("click", () => cycleFacet(button.dataset.group, decodeURIComponent(button.dataset.value)));
  });
}

function metricTag(lut) {
  if (lut.intensity == null) return null;
  return lut.intensity < .06 ? "Subtle" : lut.intensity < .15 ? "Moderate" : "Strong";
}

function communityMetricText(metrics) {
  if (!metrics) return "";
  const parts = [];
  if (metrics.rating?.count) parts.push(`★ ${Number(metrics.rating.average || 0).toFixed(1)} (${metrics.rating.count})`);
  if (Number.isFinite(metrics.downloads?.count)) parts.push(`↓ ${metrics.downloads.count.toLocaleString()}`);
  return parts.join(" · ");
}

function paintCommunityMetrics(lutId) {
  const metrics = state.communityMetrics.get(lutId);
  const text = communityMetricText(metrics);
  document.querySelectorAll(`[data-community-stats="${CSS.escape(lutId)}"]`)
    .forEach((node) => { node.textContent = text; });
  if (state.activeLut?.id === lutId) {
    els.viewerCommunityStats.textContent = text || "No community ratings or downloads yet.";
  }
}

async function loadCommunityMetrics(lut) {
  if (!lut || state.communityMetrics.has(lut.id) || state.communityMetricsPending.has(lut.id)) return;
  state.communityMetricsPending.add(lut.id);
  const [rating, downloads] = await Promise.allSettled([
    getRatings(lut.id),
    getDownloadCount(lut.id),
  ]);
  state.communityMetricsPending.delete(lut.id);
  if (rating.status !== "fulfilled" && downloads.status !== "fulfilled") return;
  state.communityMetrics.set(lut.id, {
    rating: rating.status === "fulfilled" ? rating.value : null,
    downloads: downloads.status === "fulfilled" ? downloads.value : null,
  });
  paintCommunityMetrics(lut.id);
}

function card(lut) {
  const image = selectedImage();
  const pipeline = lutPipeline(lut, image);
  const clientPreview = Boolean(lutRenderer && lut.previewAtlas && pipelineReady(pipeline));
  const needsColorSpace = Boolean(lut.previewAtlas && !pipelineReady(pipeline));
  const tags = [...new Set([metricTag(lut), ...lut.tags])].filter(Boolean).slice(0, 3);
  const selected = state.compare.includes(lut.id);
  return `<article class="lut-card" data-lut="${lut.id}">
    <button class="lut-preview" data-full-preview="${lut.id}" aria-label="Open full-frame preview of ${lut.title}">
      ${clientPreview ? `<canvas data-client-preview="${lut.id}" aria-label="${lut.title} applied to ${image.title}"></canvas>` : needsColorSpace ? `<span class="no-preview">Input/output color space required<br />Open to define the pipeline</span>` : `<span class="no-preview">Metadata only<br />Color path not yet validated</span>`}
      <span class="status">${clientPreview ? "Color managed" : needsColorSpace ? "Space required" : lut.previewType ? "Illustrative" : "No preview"}</span>
    </button>
    <div class="lut-card-body">
      <div class="lut-card-kicker">${lut.collection} · ${lut.format}</div>
      <h3 title="${lut.title}">${lut.title}</h3>
      <div class="card-community-stats" data-community-stats="${lut.id}">${escapeHtml(communityMetricText(state.communityMetrics.get(lut.id)))}</div>
      <div class="tag-row">${tags.map((tag) => `<span>${label(tag)}</span>`).join("")}</div>
      <div class="lut-card-actions">
        <button data-open="${lut.id}">Details ↗</button>
        <button data-compare="${lut.id}" class="${selected ? "selected" : ""}">${selected ? "✓ Added" : "+ Compare"}</button>
      </div>
    </div>
  </article>`;
}

function renderCatalog() {
  const generation = ++catalogRenderGeneration;
  const results = sortedResults();
  const visible = results.slice(0, state.visible);
  els.resultCount.textContent = `${results.length.toLocaleString()} transform${results.length === 1 ? "" : "s"}`;
  els.lutGrid.innerHTML = visible.map(card).join("");
  els.emptyState.hidden = results.length > 0;
  els.loadMore.hidden = visible.length >= results.length;
  els.loadMore.textContent = `Show ${Math.min(60, results.length - visible.length)} more of ${results.length}`;
  els.lutGrid.querySelectorAll("[data-full-preview]").forEach((button) => button.addEventListener("click", () => openFullPreview(button.dataset.fullPreview)));
  els.lutGrid.querySelectorAll("[data-open]").forEach((button) => button.addEventListener("click", () => openViewer(button.dataset.open)));
  els.lutGrid.querySelectorAll("[data-compare]").forEach((button) => button.addEventListener("click", () => toggleCompare(button.dataset.compare)));
  visible.forEach((lut) => loadCommunityMetrics(lut));
  if (lutRenderer) renderClientThumbnails(visible, generation);
}

async function renderClientThumbnails(luts, generation) {
  const image = selectedImage();
  const source = imageRenderSource(image);
  for (const lut of luts) {
    if (generation !== catalogRenderGeneration || selectedImage().id !== image.id) return;
    const canvas = els.lutGrid.querySelector(`[data-client-preview="${CSS.escape(lut.id)}"]`);
    if (!canvas || !lut.previewAtlas) continue;
    try {
      await lutRenderer.renderAtlas(source, `./${lut.previewAtlas}`, lut.previewAtlasSize, canvas, 480, lutPipeline(lut, image));
    } catch {
      const message = document.createElement("span");
      message.className = "no-preview";
      message.innerHTML = "Client preview<br />failed to render";
      canvas.replaceWith(message);
    }
  }
}

function renderChips() {
  const chips = [];
  if (state.query) chips.push({ label: `Search: ${state.query}`, action: () => { state.query = ""; els.searchInput.value = ""; } });
  for (const [group, values] of state.facets) for (const [value, mode] of values) {
    chips.push({ label: `${mode === "exclude" ? "Not " : ""}${label(value)}`, action: () => cycleFacet(group, value) });
  }
  els.activeChips.innerHTML = chips.map((chip, index) => `<button data-chip="${index}">${chip.label}<span>×</span></button>`).join("");
  els.activeChips.querySelectorAll("[data-chip]").forEach((button) => button.addEventListener("click", () => {
    chips[Number(button.dataset.chip)].action();
    renderAllFilterDependent();
  }));
  els.activeFilterCount.textContent = chips.length ? `(${chips.length})` : "";
}

function renderAllFilterDependent() {
  renderFacetGroups();
  renderChips();
  renderCatalog();
  syncUrl();
}

function resetFilters() {
  state.query = "";
  state.facets.clear();
  state.previewOnly = true;
  state.sort = "recommended";
  state.visible = 60;
  els.searchInput.value = "";
  els.previewOnly.checked = true;
  els.sortSelect.value = "recommended";
  renderAllFilterDependent();
}

function applyPreset(name) {
  state.facets.clear();
  state.previewOnly = name !== "technical";
  if (name === "creative") state.facets.set("transformClass", new Map([["creative-look","include"],["film-emulation","include"]]));
  if (name === "technical") state.facets.set("transformClass", new Map([["camera-transform","include"],["display-transform","include"],["color-space-conversion","include"],["tone-map","include"]]));
  if (name === "commercial") state.facets.set("license", new Map([["CC0-1.0","include"],["Unlicense","include"],["MIT","include"],["BSD-3-Clause","include"],["CC-BY-SA-4.0","include"],["GPL-3.0","include"],["LGPL-3.0","include"]]));
  if (name === "mono") state.facets.set("look", new Map([["black-and-white","include"]]));
  els.previewOnly.checked = state.previewOnly;
  renderAllFilterDependent();
}

function configureViewerColorTools(lut, image) {
  const options = colorSpaceOptions();
  for (const select of [els.viewerLutInputSpace, els.viewerLutOutputSpace, els.viewerDownloadInput, els.viewerDownloadOutput]) {
    select.innerHTML = options;
  }
  els.viewerLutInputSpace.value = state.lutInputOverrides.get(lut.id) || lut.inputColorSpace || "";
  els.viewerLutOutputSpace.value = state.lutOutputOverrides.get(lut.id) || lut.outputColorSpace || "";
  els.viewerDownloadInput.value = image.colorSpace || "";
  els.viewerDownloadOutput.value = els.viewerLutOutputSpace.value;
  updateViewerDownloadState();
}

function updateViewerDownloadState() {
  els.downloadConvertedLut.disabled = !(
    state.activeLut?.clientLut &&
    els.viewerLutInputSpace.value &&
    els.viewerLutOutputSpace.value &&
    els.viewerDownloadInput.value &&
    els.viewerDownloadOutput.value
  );
  els.downloadUnrealLut.disabled = !(
    state.activeLut?.clientLut &&
    els.viewerLutInputSpace.value &&
    els.viewerLutOutputSpace.value
  );
}

async function renderViewerLut(lut, image) {
  const sourceUrl = imageUrl(image);
  const pipeline = {
    sourceSpace: image.colorSpace,
    lutInputSpace: els.viewerLutInputSpace.value,
    lutOutputSpace: els.viewerLutOutputSpace.value,
    displaySpace: "srgb",
  };
  els.viewerCanvas.hidden = true;
  els.viewerAfter.hidden = false;
  els.viewerAfter.src = sourceUrl;
  if (!pipelineReady(pipeline)) {
    els.viewerNotice.textContent = "This LUT does not have a complete verified color path. Define both “LUT expects” and “LUT outputs” before rendering or conversion.";
    return;
  }
  if (!lutRenderer || !lut.clientLut) {
    els.viewerNotice.textContent = "This asset has no browser-renderable LUT representation.";
    return;
  }
  try {
    const source = imageRenderSource(image);
    await lutRenderer.render(source, `./${lut.clientLut}`, lut.clientLutSize, els.viewerCanvas, 1600, pipeline);
    if (state.activeLut?.id !== lut.id) return;
    els.viewerAfter.hidden = true;
    els.viewerCanvas.hidden = false;
    const assumed = lut.colorSpaceConfidence?.startsWith("assumed");
    els.viewerNotice.textContent = `${isUploadedImageId(image.id) ? "Rendered locally; your image was not uploaded. " : "Rendered locally from the reference proxy. "}Automatic path: ${colorSpaceLabel(pipeline.sourceSpace)} → ${colorSpaceLabel(pipeline.lutInputSpace)} → LUT → ${colorSpaceLabel(pipeline.lutOutputSpace)} → sRGB display.${assumed ? " The LUT input/output assignment is an explicit creative-look assumption." : ""}`;
  } catch (error) {
    els.viewerNotice.textContent = `Client render failed: ${error.message}`;
  }
}

function resetViewerCommunity(lut) {
  els.viewerCommunityStats.textContent = communityMetricText(state.communityMetrics.get(lut.id)) || "Loading community activity…";
  els.viewerRatingStatus.textContent = "";
  els.viewerRatingButtons.querySelectorAll("[data-rating]").forEach((button) => {
    button.disabled = false;
    button.textContent = "☆";
  });
  els.reportForm.hidden = true;
  els.reportCategory.value = "technical";
  els.reportDetail.value = "";
  els.reportStatus.textContent = "";
  els.reportSubmit.disabled = false;
  els.reportForm.querySelectorAll("label, div").forEach((node) => { node.hidden = false; });
  els.reportFromViewer.hidden = false;
}

async function submitViewerRating(stars) {
  const lut = state.activeLut;
  if (!lut) return;
  const buttons = [...els.viewerRatingButtons.querySelectorAll("[data-rating]")];
  buttons.forEach((button) => { button.disabled = true; });
  els.viewerRatingStatus.textContent = "Saving your rating…";
  try {
    const rating = await rateLut(lut.id, stars);
    if (state.activeLut?.id !== lut.id) return;
    const current = state.communityMetrics.get(lut.id) || {};
    state.communityMetrics.set(lut.id, { ...current, rating });
    buttons.forEach((button) => { button.textContent = Number(button.dataset.rating) <= stars ? "★" : "☆"; });
    els.viewerRatingStatus.textContent = `Saved · ${Number(rating.average || 0).toFixed(1)} from ${rating.count} rating${rating.count === 1 ? "" : "s"}.`;
    paintCommunityMetrics(lut.id);
  } catch (error) {
    if (state.activeLut?.id === lut.id) els.viewerRatingStatus.textContent = error.message;
  } finally {
    if (state.activeLut?.id === lut.id) buttons.forEach((button) => { button.disabled = false; });
  }
}

async function submitViewerReport(event) {
  event.preventDefault();
  const lut = state.activeLut;
  if (!lut) return;
  els.reportSubmit.disabled = true;
  els.reportStatus.textContent = "Sending…";
  try {
    await reportLut(lut.id, els.reportCategory.value, els.reportDetail.value);
    if (state.activeLut?.id !== lut.id) return;
    els.reportForm.querySelectorAll("label, div").forEach((node) => { node.hidden = true; });
    els.reportStatus.textContent = "Thanks, this has been flagged for review.";
    els.reportFromViewer.hidden = true;
  } catch (error) {
    if (state.activeLut?.id === lut.id) {
      els.reportStatus.textContent = error.message;
      els.reportSubmit.disabled = false;
    }
  }
}

async function openViewer(id) {
  const lut = state.catalog.luts.find((item) => item.id === id);
  if (!lut) return;
  state.activeLut = lut;
  const image = selectedImage();
  const sourceUrl = imageUrl(image);
  els.viewerOriginal.src = sourceUrl;
  els.viewerOriginal.hidden = false;
  els.viewerOriginalCanvas.hidden = true;
  els.viewerOriginal.alt = `Original ${image.title}`;
  els.viewerAfter.alt = `${lut.title} applied to ${image.title}`;
  els.viewerAfterWrap.style.clipPath = "inset(0 0 0 58%)";
  els.wipeRange.value = 58;
  els.viewerCollection.textContent = lut.collection;
  els.viewerTitle.textContent = lut.title;
  els.viewerBadges.innerHTML = [lut.transformClass, lut.format, lut.license, lut.previewStatus, lut.colorSpaceConfidence].map((v) => `<span>${label(v)}</span>`).join("");
  const rows = [
    ["Format", lut.size ? `${lut.format} · ${lut.cubeKind === "1D" ? `${lut.size}-sample 1D` : `${lut.size}³`}` : lut.format],
    ["Class", label(lut.transformClass)],
    ["License", lut.license],
    ["License basis", label(lut.licenseBasis)],
    ["Author", lut.author || "Not declared"],
    ["LUT input", colorSpaceLabel(lut.inputColorSpace)],
    ["Input encoding", `${label(lut.inputGamut)} / ${label(lut.inputTransfer)}`],
    ["LUT output", colorSpaceLabel(lut.outputColorSpace)],
    ["Output encoding", `${label(lut.outputGamut)} / ${label(lut.outputTransfer)}`],
    ["Image input", colorSpaceLabel(image.colorSpace)],
    ["Source labels", lut.sourceLabels || "Not supplied"],
    ["Duplicates", lut.duplicateAssets ? `${lut.duplicateAssets.split(";").length} upstream copies collapsed` : "None detected"],
    ["Intensity", lut.intensity == null ? "Not measured" : `${Math.round(lut.intensity * 1000) / 10}% mean deviation`],
    ["Tags", lut.tags.join(", ")],
  ];
  els.viewerMetadata.innerHTML = rows
    .map(([term, value]) => `<dt>${escapeHtml(term)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join("");
  els.viewerSource.href = lut.assetUrl || lut.source;
  els.compareFromViewer.textContent = state.compare.includes(lut.id) ? "Remove from compare" : "Add to compare";
  resetViewerCommunity(lut);
  configureViewerColorTools(lut, image);
  els.viewerDialog.showModal();
  loadCommunityMetrics(lut);
  if (lutRenderer && image.colorSpace !== "srgb") {
    try {
      await lutRenderer.renderIdentity(
        imageRenderSource(image),
        els.viewerOriginalCanvas,
        1600,
        { sourceSpace: image.colorSpace, lutInputSpace: "srgb", lutOutputSpace: "srgb", displaySpace: "srgb" },
      );
      els.viewerOriginal.hidden = true;
      els.viewerOriginalCanvas.hidden = false;
    } catch {}
  }
  await renderViewerLut(lut, image);
}

async function renderFullPreview() {
  const lut = state.activeLut;
  const image = selectedImage();
  if (!lut || !image) return;
  const generation = ++fullPreviewGeneration;
  const pipeline = lutPipeline(lut, image);
  const sourceUrl = imageUrl(image);
  els.fullPreviewCollection.textContent = lut.collection;
  els.fullPreviewTitle.textContent = lut.title;
  els.fullPreviewReference.textContent = image.title;
  els.fullPreviewFallback.src = sourceUrl;
  els.fullPreviewFallback.alt = `${image.title} without ${lut.title}`;
  els.fullPreviewFallback.hidden = false;
  els.fullPreviewCanvas.hidden = true;
  els.fullPreviewStatus.textContent = pipelineReady(pipeline)
    ? `${colorSpaceLabel(pipeline.sourceSpace)} → ${colorSpaceLabel(pipeline.lutInputSpace)} → LUT → ${colorSpaceLabel(pipeline.lutOutputSpace)} → sRGB`
    : "This LUT needs a complete input and output color path. Open Details to define it.";
  if (!pipelineReady(pipeline) || !lutRenderer || !lut.clientLut) return;
  try {
    await lutRenderer.render(imageRenderSource(image), `./${lut.clientLut}`, lut.clientLutSize, els.fullPreviewCanvas, 2400, pipeline);
    if (
      generation !== fullPreviewGeneration ||
      state.activeLut?.id !== lut.id ||
      selectedImage().id !== image.id ||
      !els.fullPreviewDialog.open
    ) return;
    els.fullPreviewFallback.hidden = true;
    els.fullPreviewCanvas.hidden = false;
  } catch (error) {
    if (generation !== fullPreviewGeneration) return;
    els.fullPreviewStatus.textContent = `Client render failed: ${error.message}`;
  }
}

function openFullPreview(id) {
  const lut = state.catalog.luts.find((item) => item.id === id);
  if (!lut) return;
  state.activeLut = lut;
  if (!els.fullPreviewDialog.open) els.fullPreviewDialog.showModal();
  renderFullPreview();
}

function navigateFullPreview(key) {
  if (!els.fullPreviewDialog.open || !state.activeLut) return;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const luts = sortedResults();
    if (!luts.length) return;
    const current = luts.findIndex((lut) => lut.id === state.activeLut.id);
    const delta = key === "ArrowRight" ? 1 : -1;
    const next = current < 0 ? 0 : (current + delta + luts.length) % luts.length;
    state.activeLut = luts[next];
  } else if (key === "ArrowUp" || key === "ArrowDown") {
    const images = allImages();
    if (!images.length) return;
    const current = Math.max(0, images.findIndex((image) => image.id === state.imageId));
    const delta = key === "ArrowDown" ? 1 : -1;
    state.imageId = images[(current + delta + images.length) % images.length].id;
    renderImages();
    renderSelectedReference();
    syncUrl();
  } else {
    return;
  }
  renderFullPreview();
}

async function downloadCatalogLut() {
  const lut = state.activeLut;
  if (!lut || els.downloadConvertedLut.disabled) return;
  els.downloadConvertedLut.disabled = true;
  els.downloadConvertedLut.textContent = "Building 33³ CUBE…";
  try {
    const text = await fetchCubeText(`./${lut.clientLut}`);
    const data = parseCube(text, lut.title);
    data.title = lut.title;
    const cube = composeCube({
      lut: data,
      newInput: els.viewerDownloadInput.value,
      lutInput: els.viewerLutInputSpace.value,
      lutOutput: els.viewerLutOutputSpace.value,
      newOutput: els.viewerDownloadOutput.value,
      title: `${lut.title} — converted by LUTr`,
    });
    const filename = `${lut.id.replace(/--[a-f0-9]{9}$/, "")}--${els.viewerDownloadInput.value}-to-${els.viewerDownloadOutput.value}.cube`;
    downloadText(filename, cube);
    beaconDownload(lut.id).then(() => {
      state.communityMetrics.delete(lut.id);
      loadCommunityMetrics(lut);
    }).catch(() => {});
  } catch (error) {
    els.viewerNotice.textContent = `Converted LUT download failed: ${error.message}`;
  } finally {
    els.downloadConvertedLut.textContent = "Download converted .cube";
    updateViewerDownloadState();
  }
}

function unrealFilename(base) {
  return `${base.replace(/--[a-f0-9]{9}$/, "").replace(/[^\w.-]+/g, "-").replace(/-+/g, "-")}--unreal-16.png`;
}

async function downloadCatalogUnrealLut() {
  const lut = state.activeLut;
  if (!lut || els.downloadUnrealLut.disabled) return;
  els.downloadUnrealLut.disabled = true;
  els.downloadUnrealLut.textContent = "Building Unreal strip…";
  try {
    const data = parseCube(await fetchCubeText(`./${lut.clientLut}`), lut.title);
    const strip = composeUnrealStrip({
      lut: data,
      lutInput: els.viewerLutInputSpace.value,
      lutOutput: els.viewerLutOutputSpace.value,
    });
    await downloadStripPng(unrealFilename(lut.title || lut.id), strip);
    beaconDownload(lut.id).then(() => {
      state.communityMetrics.delete(lut.id);
      loadCommunityMetrics(lut);
    }).catch(() => {});
  } catch (error) {
    els.viewerNotice.textContent = `Unreal LUT download failed: ${error.message}`;
  } finally {
    els.downloadUnrealLut.textContent = "Download for Unreal (.png)";
    updateViewerDownloadState();
  }
}

async function downloadUploadedUnrealStrip() {
  if (!state.uploadedLut || els.converterUnreal.disabled) return;
  els.converterUnreal.disabled = true;
  let message;
  try {
    const strip = composeUnrealStrip({
      lut: state.uploadedLut,
      lutInput: els.converterLutInput.value,
      lutOutput: els.converterLutOutput.value,
    });
    await downloadStripPng(unrealFilename(state.uploadedLut.title), strip);
    message = `Converted ${state.uploadedLut.title} to a 256×16 Unreal strip.`;
  } catch (error) {
    message = `Unreal conversion failed: ${error.message}`;
  }
  updateConverterState();
  els.converterStatus.textContent = message;
}

const SUBMISSION_STORAGE_KEY = "lutr-community-submissions";
const MAX_SUBMISSION_BYTES = 16 * 1024 * 1024;

function optionMarkup(values, placeholder = "Choose…") {
  return `<option value="">${placeholder}</option>${values.filter(Boolean).map((value) =>
    `<option value="${escapeHtml(value)}">${escapeHtml(label(value))}</option>`
  ).join("")}`;
}

function submissionColorSpaceOptions() {
  return SUBMISSION_COLOR_SPACES.map((id) => {
    const text = id ? (colorSpace(id) ? colorSpaceLabel(id) : label(id)) : "Choose a color space…";
    return `<option value="${escapeHtml(id)}">${escapeHtml(text)}</option>`;
  }).join("");
}

function checkSubmissionReady() {
  els.submissionSubmit.disabled = !(state.submissionCube && els.submissionForm.checkValidity());
}

async function loadSubmissionFile(file) {
  state.submissionCube = null;
  els.submissionPreflight.dataset.state = "";
  els.submissionPreflight.textContent = "Choose a normalized 3D CUBE up to 16 MB.";
  if (!file) {
    checkSubmissionReady();
    return;
  }
  if (file.size > MAX_SUBMISSION_BYTES) {
    els.submissionPreflight.dataset.state = "error";
    els.submissionPreflight.textContent = "The CUBE exceeds the 16 MB submission limit.";
    checkSubmissionReady();
    return;
  }
  try {
    const text = await file.text();
    const parsed = parseCube(text, file.name);
    if (parsed.kind !== "3D") throw new Error("Only 3D CUBE LUTs are accepted; 1D LUTs are not supported.");
    if (parsed.size < 2 || parsed.size > 129) throw new Error(`LUT_3D_SIZE ${parsed.size} is outside the supported range 2–129.`);
    if (parsed.domainMin.some((value) => value !== 0) || parsed.domainMax.some((value) => value !== 1)) {
      throw new Error("DOMAIN_MIN/DOMAIN_MAX must be 0 0 0 / 1 1 1 — normalize before submitting.");
    }
    state.submissionCube = { text, parsed, filename: file.name };
    if (!els.submissionTitleField.value && parsed.title) els.submissionTitleField.value = parsed.title;
    els.submissionPreflight.dataset.state = "ready";
    els.submissionPreflight.textContent = `${parsed.title || file.name} · ${parsed.size}³ · ${parsed.values.length.toLocaleString()} entries · ready for metadata review.`;
  } catch (error) {
    els.submissionPreflight.dataset.state = "error";
    els.submissionPreflight.textContent = error.message;
  }
  checkSubmissionReady();
}

function storedSubmissions() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SUBMISSION_STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.slice(0, 10) : [];
  } catch {
    return [];
  }
}

function rememberSubmission(id, title) {
  const entries = [{ id, title, savedAt: new Date().toISOString() }, ...storedSubmissions().filter((item) => item.id !== id)].slice(0, 10);
  try { localStorage.setItem(SUBMISSION_STORAGE_KEY, JSON.stringify(entries)); } catch {}
}

function submissionStatusDescription(result) {
  if (!result) return "Status unavailable";
  if (result.status === "approved" && result.lutId) return `Approved as ${result.lutId}`;
  if (result.status === "rejected") return `Rejected${result.rejectReason ? `: ${result.rejectReason}` : ""}`;
  if (result.status === "quarantined") return "Quarantined for manual rights review";
  if (result.status === "pending") return "Awaiting review";
  return label(result.status || "unknown");
}

async function refreshStoredSubmissions() {
  const entries = storedSubmissions();
  els.submissionHistory.hidden = !entries.length;
  if (!entries.length) return;
  const results = await Promise.allSettled(entries.map((entry) => getSubmissionStatus(entry.id)));
  els.submissionHistoryList.innerHTML = entries.map((entry, index) => {
    const result = results[index].status === "fulfilled" ? results[index].value : null;
    const approvedLink = result?.lutId
      ? `<a href="./?q=${encodeURIComponent(result.lutId)}#catalog">${escapeHtml(result.lutId)}</a>`
      : `<a href="${communityStatusUrl(entry.id)}">${escapeHtml(entry.id)}</a>`;
    return `<article><strong>${escapeHtml(entry.title || entry.id)}</strong><span>${escapeHtml(submissionStatusDescription(result))}</span>${approvedLink}</article>`;
  }).join("");
}

function submissionMeta() {
  return {
    title: els.submissionTitleField.value.trim(),
    author: els.submissionAuthor.value.trim(),
    license: els.submissionLicense.value.trim(),
    licenseBasis: els.submissionLicenseBasis.value,
    transformClass: els.submissionTransformClass.value,
    inputColorSpace: els.submissionInputColorSpace.value,
    outputColorSpace: els.submissionOutputColorSpace.value,
    colorSpaceConfidence: els.submissionConfidence.value,
    authorUrl: els.submissionAuthorUrl.value.trim(),
    licenseUrl: els.submissionLicenseUrl.value.trim(),
    source: els.submissionSource.value.trim(),
    assetUrl: els.submissionAssetUrl.value.trim(),
    tags: els.submissionTags.value.split(",").map((tag) => tag.trim()).filter(Boolean).slice(0, 20),
  };
}

async function handleSubmission(event) {
  event.preventDefault();
  if (!state.submissionCube || !els.submissionForm.reportValidity()) return;
  els.submissionSubmit.disabled = true;
  els.submissionSubmit.textContent = "Submitting…";
  els.submissionStatus.dataset.state = "";
  els.submissionStatus.textContent = "Uploading the CUBE and metadata for independent validation…";
  const meta = submissionMeta();
  try {
    const result = await submitLut({ cube: state.submissionCube.text, meta });
    rememberSubmission(result.id, meta.title);
    const note = result.status === "quarantined" ? result.note : "Submitted for review.";
    els.submissionStatus.innerHTML = `${escapeHtml(note)} Submission ID: <a href="${communityStatusUrl(result.id)}">${escapeHtml(result.id)}</a>`;
    refreshStoredSubmissions();
  } catch (error) {
    els.submissionStatus.dataset.state = "error";
    if (error.status === 409 && error.body?.existingLutId) {
      const id = error.body.existingLutId;
      els.submissionStatus.innerHTML = `This numerical transform is already in the catalog: <a href="./?q=${encodeURIComponent(id)}#catalog">${escapeHtml(id)}</a>`;
    } else if (error.status === 409 && error.body?.submissionId) {
      const id = error.body.submissionId;
      rememberSubmission(id, meta.title);
      els.submissionStatus.innerHTML = `This numerical transform is already awaiting review: <a href="${communityStatusUrl(id)}">${escapeHtml(id)}</a>`;
      refreshStoredSubmissions();
    } else if (error.status === 413) {
      els.submissionStatus.textContent = "The request is too large. Community submissions are limited to a 16 MB CUBE.";
    } else {
      els.submissionStatus.textContent = error.message;
    }
  } finally {
    els.submissionSubmit.textContent = "Submit for review";
    checkSubmissionReady();
  }
}

function toggleCompare(id) {
  const index = state.compare.indexOf(id);
  if (index >= 0) state.compare.splice(index, 1);
  else if (state.compare.length < 4) state.compare.push(id);
  renderCompareTray();
  renderCatalog();
  if (state.activeLut?.id === id) els.compareFromViewer.textContent = state.compare.includes(id) ? "Remove from compare" : "Add to compare";
}

function renderCompareTray() {
  els.compareTray.hidden = state.compare.length === 0;
  els.compareCount.textContent = state.compare.length;
  const luts = state.compare.map((id) => state.catalog.luts.find((lut) => lut.id === id)).filter(Boolean);
  els.compareNames.textContent = luts.map((lut) => lut.title).join(" · ");
  els.openCompare.disabled = state.compare.length < 2;
}

async function openCompareDialog() {
  const image = selectedImage();
  const luts = state.compare.map((id) => state.catalog.luts.find((lut) => lut.id === id)).filter(Boolean);
  els.compareGrid.innerHTML = luts.map((lut) => `
    <article class="compare-item">
      <img src="${imageUrl(image)}" alt="${image.title} before ${lut.title}" />
      <canvas data-compare-preview="${lut.id}" hidden></canvas>
      <h3>${lut.title}</h3><p>${lut.collection} · ${lut.license}</p>
    </article>`).join("");
  els.compareDialog.showModal();
  if (!lutRenderer) return;
  for (const lut of luts) {
    const pipeline = lutPipeline(lut, image);
    if (!lut.previewAtlas || !pipelineReady(pipeline)) continue;
    const canvas = els.compareGrid.querySelector(`[data-compare-preview="${CSS.escape(lut.id)}"]`);
    try {
      await lutRenderer.renderAtlas(imageRenderSource(image), `./${lut.previewAtlas}`, lut.previewAtlasSize, canvas, 800, pipeline);
      canvas.hidden = false;
      canvas.previousElementSibling.hidden = true;
    } catch {}
  }
}

function updateConverterState() {
  const ready = state.uploadedLut && [
    els.converterLutInput.value,
    els.converterLutOutput.value,
    els.converterNewInput.value,
    els.converterNewOutput.value,
  ].every((id) => Boolean(colorSpace(id)));
  els.converterDownload.disabled = !ready;
  els.converterUnreal.disabled = !(state.uploadedLut &&
    colorSpace(els.converterLutInput.value) && colorSpace(els.converterLutOutput.value));
  if (state.uploadedLut) {
    const lut = state.uploadedLut;
    const dimensions = lut.kind === "1D" ? `${lut.size}-sample 1D` : `${lut.size}³`;
    const action = ready ? "Ready to convert in this browser." : "Declare all four color spaces to enable conversion.";
    els.converterStatus.textContent = `${lut.title} · ${dimensions} · ${lut.values.length.toLocaleString()} entries. ${action}`;
  }
}

async function loadConverterFile(file) {
  state.uploadedLut = null;
  els.converterDownload.disabled = true;
  els.converterUnreal.disabled = true;
  if (!file) {
    els.converterStatus.textContent = "Choose a 1D or 3D CUBE file to begin.";
    return;
  }
  try {
    const lut = parseCube(await file.text(), file.name);
    state.uploadedLut = lut;
    if (colorSpace(lut.declaredInput)) els.converterLutInput.value = lut.declaredInput;
    if (colorSpace(lut.declaredOutput)) els.converterLutOutput.value = lut.declaredOutput;
    if (els.converterLutInput.value) els.converterNewInput.value = els.converterLutInput.value;
    if (els.converterLutOutput.value) els.converterNewOutput.value = els.converterLutOutput.value;
    const dimensions = lut.kind === "1D" ? `${lut.size}-sample 1D` : `${lut.size}³`;
    els.converterStatus.textContent = `${lut.title} · ${dimensions} · ${lut.values.length.toLocaleString()} entries. Declare all four color spaces to enable conversion.`;
  } catch (error) {
    els.converterStatus.textContent = `Could not read LUT: ${error.message}`;
  }
  updateConverterState();
}

function downloadUploadedConversion() {
  if (!state.uploadedLut || els.converterDownload.disabled) return;
  els.converterDownload.disabled = true;
  els.converterDownload.textContent = "Converting…";
  try {
    const cube = composeCube({
      lut: state.uploadedLut,
      newInput: els.converterNewInput.value,
      lutInput: els.converterLutInput.value,
      lutOutput: els.converterLutOutput.value,
      newOutput: els.converterNewOutput.value,
      size: Number(els.converterSize.value),
      title: `${state.uploadedLut.title} — converted by LUTr`,
    });
    const safeTitle = state.uploadedLut.title.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-");
    downloadText(`${safeTitle}--${els.converterNewInput.value}-to-${els.converterNewOutput.value}.cube`, cube);
    els.converterStatus.textContent = `Converted ${state.uploadedLut.title} to a ${els.converterSize.value}³ CUBE.`;
  } catch (error) {
    els.converterStatus.textContent = `Conversion failed: ${error.message}`;
  } finally {
    els.converterDownload.textContent = "Convert and download";
    updateConverterState();
  }
}

function bindEvents() {
  let timer;
  els.searchInput.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { state.query = els.searchInput.value; state.visible = 60; renderAllFilterDependent(); }, 120);
  });
  els.previewOnly.addEventListener("change", () => { state.previewOnly = els.previewOnly.checked; renderAllFilterDependent(); });
  els.sortSelect.addEventListener("change", () => { state.sort = els.sortSelect.value; renderCatalog(); syncUrl(); });
  els.clearFilters.addEventListener("click", resetFilters);
  els.emptyReset.addEventListener("click", resetFilters);
  els.loadMore.addEventListener("click", () => { state.visible += 60; renderCatalog(); });
  els.surpriseButton.addEventListener("click", () => {
    const image = state.catalog.images[Math.floor(Math.random() * state.catalog.images.length)];
    setImage(image.id);
  });
  els.imageColorSpace.addEventListener("change", () => {
    const image = selectedImage();
    if (!image || !colorSpace(els.imageColorSpace.value)) return;
    image.colorSpace = els.imageColorSpace.value;
    image.colorSpaceReason = `Chosen manually: interpret the decoded pixels as ${colorSpaceLabel(image.colorSpace)}.`;
    image.colorSpaceConfidence = "user";
    if (isUploadedImageId(image.id)) image.encoding = `${image.subtitle.split(" · ")[0].replace("Your local ", "")} · ${colorSpaceLabel(image.colorSpace)}`;
    renderSelectedReference();
    renderCatalog();
  });
  els.uploadImageButton.addEventListener("click", () => els.imageUpload.click());
  els.imageUpload.addEventListener("change", () => useUploadedImages(els.imageUpload.files || []));
  document.querySelectorAll("[data-preset]").forEach((button) => button.addEventListener("click", () => applyPreset(button.dataset.preset)));
  els.openFilters.addEventListener("click", () => { els.filterPanel.classList.add("open"); els.filterScrim.classList.add("open"); });
  els.filterScrim.addEventListener("click", () => { els.filterPanel.classList.remove("open"); els.filterScrim.classList.remove("open"); });
  els.viewerClose.addEventListener("click", () => els.viewerDialog.close());
  els.viewerDialog.addEventListener("click", (event) => { if (event.target === els.viewerDialog) els.viewerDialog.close(); });
  els.fullPreviewClose.addEventListener("click", () => els.fullPreviewDialog.close());
  els.fullPreviewDialog.addEventListener("close", () => {
    fullPreviewGeneration += 1;
    renderCatalog();
  });
  document.addEventListener("keydown", (event) => {
    if (!els.fullPreviewDialog.open || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    navigateFullPreview(event.key);
  });
  els.wipeRange.addEventListener("input", () => { els.viewerAfterWrap.style.clipPath = `inset(0 0 0 ${Number(els.wipeRange.value)}%)`; });
  els.viewerLutInputSpace.addEventListener("change", () => {
    if (!state.activeLut) return;
    state.lutInputOverrides.set(state.activeLut.id, els.viewerLutInputSpace.value);
    updateViewerDownloadState();
    renderViewerLut(state.activeLut, selectedImage());
  });
  els.viewerLutOutputSpace.addEventListener("change", () => {
    if (!state.activeLut) return;
    state.lutOutputOverrides.set(state.activeLut.id, els.viewerLutOutputSpace.value);
    if (!els.viewerDownloadOutput.value) els.viewerDownloadOutput.value = els.viewerLutOutputSpace.value;
    updateViewerDownloadState();
    renderViewerLut(state.activeLut, selectedImage());
  });
  els.viewerDownloadInput.addEventListener("change", updateViewerDownloadState);
  els.viewerDownloadOutput.addEventListener("change", updateViewerDownloadState);
  els.downloadConvertedLut.addEventListener("click", downloadCatalogLut);
  els.downloadUnrealLut.addEventListener("click", downloadCatalogUnrealLut);
  els.compareFromViewer.addEventListener("click", () => state.activeLut && toggleCompare(state.activeLut.id));
  els.viewerRatingButtons.querySelectorAll("[data-rating]").forEach((button) => {
    button.addEventListener("click", () => submitViewerRating(Number(button.dataset.rating)));
  });
  els.reportFromViewer.addEventListener("click", () => {
    els.reportForm.hidden = !els.reportForm.hidden;
    if (!els.reportForm.hidden) els.reportCategory.focus();
  });
  els.reportCancel.addEventListener("click", () => { els.reportForm.hidden = true; });
  els.reportForm.addEventListener("submit", submitViewerReport);
  els.clearCompare.addEventListener("click", () => { state.compare = []; renderCompareTray(); renderCatalog(); });
  els.openCompare.addEventListener("click", openCompareDialog);
  els.compareClose.addEventListener("click", () => els.compareDialog.close());
  els.compareDialog.addEventListener("click", (event) => { if (event.target === els.compareDialog) els.compareDialog.close(); });
  els.converterFile.addEventListener("change", () => loadConverterFile(els.converterFile.files?.[0]));
  for (const select of [els.converterLutInput, els.converterLutOutput, els.converterNewInput, els.converterNewOutput]) {
    select.addEventListener("change", updateConverterState);
  }
  els.converterDownload.addEventListener("click", downloadUploadedConversion);
  els.converterUnreal.addEventListener("click", downloadUploadedUnrealStrip);
  els.submissionFile.addEventListener("change", () => loadSubmissionFile(els.submissionFile.files?.[0]));
  els.submissionForm.addEventListener("input", checkSubmissionReady);
  els.submissionForm.addEventListener("change", checkSubmissionReady);
  els.submissionForm.addEventListener("submit", handleSubmission);
}

async function init() {
  parseUrl();
  const response = await fetch("./data/catalog.json");
  if (!response.ok) throw new Error(`Catalog failed to load: ${response.status}`);
  state.catalog = await response.json();
  const spaceOptions = colorSpaceOptions();
  els.imageColorSpace.innerHTML = spaceOptions;
  for (const select of [
    els.converterLutInput, els.converterLutOutput, els.converterNewInput, els.converterNewOutput,
  ]) select.innerHTML = spaceOptions;
  els.submissionInputColorSpace.innerHTML = submissionColorSpaceOptions();
  els.submissionOutputColorSpace.innerHTML = submissionColorSpaceOptions();
  els.submissionTransformClass.innerHTML = optionMarkup(SUBMISSION_TRANSFORM_CLASSES, "Choose a transform class…");
  els.submissionConfidence.innerHTML = optionMarkup(SUBMISSION_CONFIDENCE, "Choose a confidence level…");
  els.submissionLicenseBasis.innerHTML = optionMarkup(SUBMISSION_LICENSE_BASIS, "Choose a license basis…");
  for (const image of state.catalog.images) {
    image.colorSpaceConfidence ||= "declared";
    image.colorSpaceReason ||= `Catalog metadata declares ${colorSpaceLabel(image.colorSpace)}. Change this if the reference was encoded differently.`;
  }
  try {
    lutRenderer = new LutRenderer();
  } catch (error) {
    console.warn(error);
  }
  if (!state.catalog.images.some((image) => image.id === state.imageId)) state.imageId = state.catalog.images[0].id;
  els.statLuts.textContent = state.catalog.stats.luts.toLocaleString();
  els.statPreviews.textContent = state.catalog.stats.previewable.toLocaleString();
  els.statCollections.textContent = state.catalog.stats.collections;
  els.searchInput.value = state.query;
  els.previewOnly.checked = state.previewOnly;
  els.sortSelect.value = state.sort;
  renderImages();
  renderSelectedReference();
  renderAllFilterDependent();
  renderCompareTray();
  bindEvents();
  checkSubmissionReady();
  refreshStoredSubmissions();
}

init().catch((error) => {
  console.error(error);
  els.lutGrid.innerHTML = `<div class="empty-state"><h3>Catalog failed to load.</h3><p>${error.message}</p></div>`;
});
