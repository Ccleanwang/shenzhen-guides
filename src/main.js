import { addStayMarkers } from "./lodging.js";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const mobile = window.matchMedia("(max-width: 600px)");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const sheet = $("#sheet");
const lightbox = $("#lightbox");
let activePlan = "plan1";
let activePoint = null;
let activePanel = null;
let returnFocus = null;
let activeImageButton = null;
let restoringState = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
  }[char]));
}

let routeData;
let data;
let execution;
let hotels;
try {
  const responses = await Promise.all([
    fetch("data/routes.json"),
    fetch("data/plan.json"),
    fetch("data/execution.json"),
    fetch("data/lodging.json")
  ]);
  if (!responses[0].ok) throw new Error(`道路数据加载失败：${responses[0].status}`);
  if (!responses[1].ok) throw new Error(`景点资料加载失败：${responses[1].status}`);
  if (!responses[2].ok) throw new Error(`行前资料加载失败：${responses[2].status}`);
  [routeData, data, execution, hotels] = await Promise.all(responses.map(response => response.json()));
  $("#dataStatus").hidden = true;
} catch (error) {
  const status = $("#dataStatus");
  status.classList.add("is-error");
  status.setAttribute("role", "alert");
  const message = error instanceof TypeError ? "行程资料请求失败" : error.message;
  status.innerHTML = `<span>${escapeHtml(message)}，请检查网络后重试。</span><button id="dataRetry">重新加载</button>`;
  $("#dataRetry").addEventListener("click", () => window.location.reload());
  throw error;
}

const pointContent = {};
data.points.forEach(point => {
  const key = point.id === "yueliangwan" ? "nanao" : point.id;
  pointContent[key] = {
    ...point,
    number: { dongchong: "1", observatory: "2", xichong: "3", yangmeikeng: "4", yueliangwan: "4" }[point.id],
    labelOffset: {
      dongchong: [-24, -32], observatory: [52, 22], xichong: [-52, -26],
      yangmeikeng: [0, 30], yueliangwan: [-8, 30]
    }[point.id]
  };
});

const map = L.map("map", {
  zoomControl: false,
  attributionControl: true,
  preferCanvas: true,
  minZoom: 8,
  maxZoom: 18,
  zoomSnap: 0.25,
  wheelPxPerZoomLevel: 90
});

const mapStatus = $("#mapStatus");
const mapStatusText = $("#mapStatusText");
let tileSlowTimer;
let tileErrors = 0;

function showMapStatus(message) {
  mapStatusText.textContent = message;
  mapStatus.hidden = false;
}

function hideMapStatus() {
  window.clearTimeout(tileSlowTimer);
  mapStatus.hidden = true;
}

const baseTiles = L.tileLayer("https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}", {
  maxZoom: 18,
  attribution: "&copy; 高德地图 · 道路路径 OSRM / OpenStreetMap"
});
baseTiles.on("loading", () => {
  window.clearTimeout(tileSlowTimer);
  tileErrors = 0;
  tileSlowTimer = window.setTimeout(() => showMapStatus("底图加载较慢，路线与行程资料仍可使用。"), 5000);
});
baseTiles.on("tileerror", () => {
  tileErrors += 1;
  if (tileErrors >= 2) {
    window.clearTimeout(tileSlowTimer);
    showMapStatus("部分底图加载失败，可重试或查看文字行程。");
  }
});
baseTiles.on("load", () => {
  if (tileErrors) showMapStatus("部分底图加载失败，可重试或查看文字行程。");
  else hideMapStatus();
});
baseTiles.addTo(map);
$("#mapRetry").addEventListener("click", () => {
  showMapStatus("正在重新加载底图…");
  baseTiles.redraw();
});
$("#mapBriefing").addEventListener("click", event => openBriefing(event.currentTarget));

const layers = {
  common: L.layerGroup(),
  plan1: L.layerGroup(),
  plan2: L.layerGroup(),
  access: { plan1: L.layerGroup(), plan2: L.layerGroup() },
  transfer: { plan1: L.layerGroup(), plan2: L.layerGroup() }
};
const markers = { common: L.layerGroup(), plan1: L.layerGroup(), plan2: L.layerGroup() };
const roadCoordinates = key => routeData.routes[key].coordinates.map(([lon, lat]) => [lat, lon]);
const hikeLatLngs = routeData.hiking.coordinates.map(([lon, lat]) => [lat, lon]);

function near(a, b) {
  return Math.abs(a[0] - b[0]) < 0.00005 && Math.abs(a[1] - b[1]) < 0.00005;
}

function withoutSharedSuffix(route, branch) {
  // 驶入与驶出方向相反；优先识别反向共线，避免局部绕行形成假回路。
  let bestOverlap = null;
  const routeStart = Math.max(0, route.length - 350);
  const branchLimit = Math.min(160, branch.length - 1);
  for (let routeIndex = routeStart; routeIndex < route.length - 2; routeIndex += 1) {
    for (let branchIndex = 0; branchIndex < branchLimit; branchIndex += 1) {
      let length = 0;
      while (routeIndex + length < route.length && branchIndex - length >= 0 &&
        near(route[routeIndex + length], branch[branchIndex - length])) length += 1;
      if (length >= 3 && (!bestOverlap || length > bestOverlap.length)) {
        bestOverlap = { routeIndex, length };
      }
    }
  }
  if (bestOverlap) return route.slice(0, bestOverlap.routeIndex + 1);

  let shared = 0;
  while (shared < route.length && shared < branch.length && near(route[route.length - 1 - shared], branch[shared])) shared += 1;
  return shared > 2 ? route.slice(0, route.length - shared + 1) : route;
}

function withoutSharedPrefix(route, branch) {
  let shared = 0;
  while (shared < route.length && shared < branch.length && near(route[shared], branch[shared])) shared += 1;
  return shared > 2 ? route.slice(shared - 1) : route;
}

function addDirectionArrow(latlngs, target, kind) {
  if (latlngs.length < 2) return;
  const index = Math.max(0, Math.min(latlngs.length - 2, Math.floor((latlngs.length - 1) * .58)));
  const a = latlngs[index];
  const b = latlngs[index + 1];
  const start = map.project(a, 13);
  const end = map.project(b, 13);
  const angle = Math.atan2(end.y - start.y, end.x - start.x) * 180 / Math.PI;
  const color = kind === "plan1" ? "#d56f47" : kind === "plan2" ? "#16877d" : kind === "transfer" ? "#7a8589" : "#415b69";
  const marker = L.marker([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], {
    icon: L.divIcon({
      className: "direction-marker",
      html: `<span class="direction-arrow" aria-hidden="true" style="--direction:${angle}deg;--route-color:${color}"><svg viewBox="0 0 24 24"><path d="M5 12h13m-5-5 5 5-5 5"/></svg></span>`,
      iconSize: [26, 26], iconAnchor: [13, 13]
    }),
    interactive: false, keyboard: false, zIndexOffset: -500
  });
  target.addLayer(marker);
}

const routeLines = [];

function trackLine(line, weight) {
  routeLines.push({ line, weight });
  return line;
}

function updateRouteWeight() {
  const zoom = map.getZoom();
  const scale = zoom < 11 ? .78 : zoom < 12 ? .9 : 1;
  routeLines.forEach(({ line, weight }) => line.setStyle({ weight: weight * scale }));
}

function addRoad(latlngs, target, kind) {
  const isTransfer = kind === "transfer";
  const isPlan = kind.startsWith("plan");
  const color = kind === "plan1" ? "#d56f47" : kind === "plan2" ? "#16877d" : isTransfer ? "#7a8589" : "#415b69";
  const casingWeight = isPlan ? 8 : 6;
  const routeWeight = isPlan ? 4.5 : isTransfer ? 3 : 4;
  target.addLayer(trackLine(L.polyline(latlngs, {
    color: "#f8faf8", weight: casingWeight,
    opacity: .86, lineCap: "round", lineJoin: "round", interactive: false
  }), casingWeight));
  target.addLayer(trackLine(L.polyline(latlngs, {
    color, weight: routeWeight,
    opacity: isTransfer ? .8 : .94, lineCap: "round", lineJoin: "round",
    dashArray: isTransfer ? "2 9" : null, interactive: false
  }), routeWeight));
  addDirectionArrow(latlngs, target, kind);
}

["plan1", "plan2"].forEach(plan => {
  const branch = roadCoordinates(plan);
  addRoad(withoutSharedSuffix(roadCoordinates("access"), branch), layers.access[plan], "access");
  addRoad(withoutSharedPrefix(roadCoordinates("transfer"), branch), layers.transfer[plan], "transfer");
  addRoad(branch, layers[plan], plan);
});

layers.common.addLayer(trackLine(L.polyline(hikeLatLngs, {
  color: "#f8faf8", weight: 6, opacity: .82, lineCap: "round", lineJoin: "round", interactive: false
}), 6));
layers.common.addLayer(trackLine(L.polyline(hikeLatLngs, {
  color: "#415b69", weight: 3.5, opacity: .92, dashArray: "9 9", lineCap: "round", lineJoin: "round", interactive: false
}), 3.5));
addDirectionArrow(hikeLatLngs, layers.common, "common");

function markerIcon(point) {
  const [x, y] = point.labelOffset;
  return L.divIcon({
    className: `custom-marker ${point.plan} ${point.plan === "common" ? "common-point" : "branch-point"}`,
    html: `<div class="marker-hit"><span class="marker-dot">${point.number}</span><span class="marker-label" style="--label-x:${x}px;--label-y:${y}px">${escapeHtml(point.name)}</span></div>`,
    iconSize: [52, 52], iconAnchor: [26, 26]
  });
}

Object.entries(pointContent).forEach(([key, point]) => {
  const [lon, lat] = routeData.points[key];
  const marker = L.marker([lat, lon], {
    icon: markerIcon(point), keyboard: true, title: point.name,
    riseOnHover: true, riseOffset: 100
  });
  marker.on("click", () => openPoint(key, marker));
  marker.on("add", () => {
    const element = marker.getElement();
    if (element) element.setAttribute("aria-label", `${point.name}，${point.duration}，查看详情`);
  });
  markers[point.plan].addLayer(marker);
  point.marker = marker;
});

const [startLon, startLat] = routeData.points.start;
L.marker([startLat, startLon], {
  icon: L.divIcon({
    className: "custom-marker origin-marker",
    html: '<div class="marker-hit"><span class="marker-dot"></span><span class="marker-label" style="--label-x:0px;--label-y:22px">市区参考起点</span></div>',
    iconSize: [52, 52], iconAnchor: [26, 26]
  }), interactive: false, keyboard: false
}).addTo(markers.common);

const overviewMarker = L.marker(pointContent.observatory.marker.getLatLng(), {
  title: "东涌—天文台—西涌，查看半岛路线",
  icon: L.divIcon({
    className: "overview-marker", html: "<span>东涌 · 天文台 · 西涌</span>",
    iconSize: [148, 44], iconAnchor: [132, 0]
  })
}).on("click", () => fitMap(false));
let overviewVisible = false;

function setOverview(visible) {
  overviewVisible = visible;
  $("#map").classList.toggle("show-overview", visible);
  if (visible) overviewMarker.addTo(map);
  else overviewMarker.remove();
  const button = $("#fitMap");
  button.textContent = visible ? "看半岛" : "全图";
  button.setAttribute("aria-label", visible ? "返回半岛路线" : "显示完整路线");
}

function visibleBounds(includeAccess = true) {
  const coords = [];
  if (includeAccess) coords.push(...roadCoordinates("access"));
  coords.push(...roadCoordinates("transfer"), ...roadCoordinates(activePlan), ...hikeLatLngs);
  return L.latLngBounds([...coords, ...hotels.map(hotel => hotel.coords)]);
}

function fitMap(includeAccess = true) {
  setOverview(includeAccess);
  const topbarHeight = Math.ceil($(".topbar").getBoundingClientRect().height);
  map.fitBounds(visibleBounds(includeAccess), {
    paddingTopLeft: L.point(mobile.matches ? 24 : 40, topbarHeight + (mobile.matches ? 16 : 24)),
    paddingBottomRight: L.point(mobile.matches ? 24 : 40, mobile.matches ? 60 : 48),
    maxZoom: includeAccess ? 11 : 13,
    animate: !reducedMotion.matches,
    duration: .25
  });
}

function updateMarkerSelection() {
  for (const {hotel,marker} of stayMarkers) {
    const selected = activePanel === `hotel:${new URL(hotel.url).searchParams.get('hotelId')}`;
    marker.getElement()?.classList.toggle('is-selected', selected);
    marker.setZIndexOffset(selected ? 1000 : 0);
  }
  Object.values(pointContent).forEach(point => {
    const selected = point === pointContent[activePoint];
    const element = point.marker.getElement();
    if (element) element.classList.toggle("is-selected", selected);
    point.marker.setZIndexOffset(selected ? 1000 : 0);
  });
}

function updateLabelLayer() {
  if (overviewVisible && map.getZoom() > 11) setOverview(false);
  $("#map").classList.toggle("labels-detailed", map.getZoom() >= 11.5);
}

function writeUrl() {
  if (restoringState) return;
  const url = new URL(window.location.href);
  url.searchParams.set("plan", activePlan);
  if (activePoint) url.searchParams.set("point", pointContent[activePoint].id);
  else url.searchParams.delete("point");
  if (activePanel?.startsWith("hotel:")) url.searchParams.set("hotel", activePanel.slice(6));
  else url.searchParams.delete("hotel");
  if (activePanel === "briefing") url.searchParams.set("view", "briefing");
  else url.searchParams.delete("view");
  window.history.pushState({ plan: activePlan, point: activePoint, panel: activePanel }, "", url);
}

function setPlan(plan, fit = false, sync = true) {
  const changed = activePlan !== plan;
  activePlan = plan;
  [layers.common, layers.plan1, layers.plan2, layers.access.plan1, layers.access.plan2,
    layers.transfer.plan1, layers.transfer.plan2, markers.common, markers.plan1, markers.plan2]
    .forEach(layer => map.removeLayer(layer));
  map.addLayer(layers.access[plan]);
  map.addLayer(layers.transfer[plan]);
  map.addLayer(layers.common);
  map.addLayer(layers[plan]);
  map.addLayer(markers.common);
  map.addLayer(markers[plan]);
  $("#segment").dataset.active = plan;
  $("#planSummary").textContent = execution.plans[plan].summary;
  $$(".plan-btn").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.plan === plan)));
  const pointUnavailable = activePoint && pointContent[activePoint].plan !== "common" && pointContent[activePoint].plan !== plan;
  if (pointUnavailable) {
    activePoint = null;
    activePanel = null;
    updateMarkerSelection();
    if (sheet.open) sheet.close();
  }
  if (fit) fitMap(false);
  if (sync && changed) writeUrl();
}

map.on("zoomend", updateLabelLayer);
map.on("zoomend", updateRouteWeight);
$$(".plan-btn").forEach(button => button.addEventListener("click", () => setPlan(button.dataset.plan)));
$("#zoomIn").addEventListener("click", () => map.zoomIn());
$("#zoomOut").addEventListener("click", () => map.zoomOut());
$("#fitMap").addEventListener("click", () => fitMap(!overviewVisible));
$("#briefingBtn").addEventListener("click", event => openBriefing(event.currentTarget));

function planName(plan) {
  return { common: "共同路线", plan1: "方案一 · 杨梅坑", plan2: "方案二 · 月亮湾" }[plan];
}

const statusLabels = {
  "双源已核": "位置双源已核",
  "地图已核": "位置已核",
  "美团已核": "美团信息已核",
  "公开地址＋美团已核": "地址已核",
  "地址与地图待复核": "位置待复核",
  "高德 POI 待复核": "位置待复核",
  "地图待复核": "位置待复核",
  "地址、地图与营业待复核": "位置／营业待复核",
  "当天营业、计价与等位待确认": "营业／计价／等位待确认",
  "地图及清晨到店待复核": "位置／清晨到店待复核",
  "沙滩进入条件与当天堂食待确认": "进入／堂食待确认",
  "当天堂食与配送时段分开确认": "堂食／配送分开确认",
  "该定位下美团外卖未检索到": "美团外卖未检索到",
  "地图与本轮美团外卖未核": "位置／美团未核",
  "接驳待临行确认": "接驳待确认"
};

function statusHtml(status) {
  const parts = String(status ?? "").split(/[｜／]/).flatMap(part => {
    if (part.includes("，") && /已确认|已核/.test(part) && /待/.test(part)) return part.split("，");
    return [part];
  }).map(part => part.trim()).filter(Boolean);
  if (!parts.length) return "";
  return `<span class="verification-list">${parts.map(part => {
    const tone = /待|未核|未检索/.test(part) ? "pending" : /已确认|已核/.test(part) ? "done" : "info";
    return `<span class="verify-status ${tone}" title="${escapeHtml(part)}">${escapeHtml(statusLabels[part] ?? part)}</span>`;
  }).join("")}</span>`;
}

function renderContactList(ids) {
  return `<ul class="contact-list">${ids.map(id => {
    const contact = execution.contacts[id];
    if (!contact) return "";
    return `<li><a href="tel:${escapeHtml(contact.number)}">
      <span class="contact-number">${escapeHtml(contact.name)} ${escapeHtml(contact.number)}</span>
      <span class="contact-usage">${escapeHtml(contact.usage)}</span>
    </a></li>`;
  }).join("")}</ul>`;
}

function renderLinks(sources) {
  return `<ul class="links">${sources.map(source => `<li><a href="${escapeHtml(source.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.name)}<span aria-hidden="true"> ↗</span></a></li>`).join("")}</ul>`;
}

function serviceGroup(service) {
  if (/公厕|厕所/.test(service.name)) return "洗手间";
  if (/垃圾/.test(service.name)) return "现场提示";
  if (/饮用水|路粮|便利店|超市|7-Eleven|711|美宜佳|天福/.test(service.name)) return "补给";
  return "餐饮";
}

function renderServices(services) {
  const groups = ["餐饮", "补给", "洗手间", "现场提示"]
    .map(name => ({ name, items: services.filter(service => serviceGroup(service) === name) }))
    .filter(group => group.items.length);
  return `<div class="service-groups">${groups.map(group => `<section class="service-group" aria-labelledby="service-${escapeHtml(group.name)}">
    <h4 id="service-${escapeHtml(group.name)}">${escapeHtml(group.name)}<span>${group.items.length}</span></h4>
    <ul class="service-list">${group.items.map(service => `<li><span class="service-name">${escapeHtml(service.name)}</span><span class="service-detail">${escapeHtml(service.detail)}</span>${statusHtml(service.status)}${service.links?.length ? `<span class="service-links">${service.links.map(item => `<a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.name)}<span aria-hidden="true"> ↗</span></a>`).join("")}</span>` : ""}</li>`).join("")}</ul>
  </section>`).join("")}</div>`;
}

function renderNavigation(pointSource, key) {
  if (!pointSource) return "";
  const notes = {
    dongchong: "先确认入口与开放状态，再在高德中核对下车点。",
    observatory: "仅用于查看位置；社会车辆不能驶入天文台内部。",
    xichong: "优先核对西涌 P7 停车场，避免直接导航到海边。",
    yangmeikeng: "优先核对杨梅坑 P1 停车场，再换乘接驳。",
    nanao: "优先核对水头沙—月亮湾游客中心停车场。"
  };
  return `<div class="navigation-action"><a class="primary-action" data-navigation href="${escapeHtml(pointSource)}" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 9 9-9 9-9-9 9-9Z"/><path d="m9 15 1-5 5-1-1 5-5 1Z"/></svg>高德查看／导航<span aria-hidden="true">↗</span></a><p>${escapeHtml(notes[key])}</p></div>`;
}

function presentSheet(trigger) {
  const wasOpen = sheet.open;
  sheet.scrollTop = 0;
  if (!wasOpen) returnFocus = trigger;
  $("#sheetClose").addEventListener("click", () => sheet.close());
  if (!wasOpen) sheet.showModal();
  $("#sheetClose").focus({ preventScroll: true });
}

function renderGallery(images = []) {
  if (!images.length) return "";
  return `<details class="disclosure"><summary>参考图（${images.length}）<span class="summary-plus" aria-hidden="true"></span></summary>
        <div class="disclosure-body"><div class="img-grid">${images.map((image, index) => `
          <figure><button class="img-btn" data-index="${index}" aria-label="放大图片：${escapeHtml(image.caption)}"><img src="${escapeHtml(image.src)}" alt="${escapeHtml(image.caption)}" loading="lazy"></button><figcaption>${escapeHtml(image.caption)}</figcaption></figure>`).join("")}</div></div>
      </details>`;
}

function openPoint(key, marker, sync = true) {
  const point = pointContent[key];
  const sourceId = point.id;
  const info = execution.points[sourceId];
  activePoint = key;
  activePanel = "point";
  sheet.style.setProperty("--accent", point.plan === "plan2" ? "var(--p-plan2)" : point.plan === "plan1" ? "var(--p-plan1)" : "var(--p-common)");
  const pointSource = routeData.meta.pointSources?.[key];
  const sources = pointSource ? [...point.sources, { name: "地图点位｜高德地图", url: pointSource }] : point.sources;
  const cover = point.images[0];
  sheet.innerHTML = `<div class="sheet-inner">
    ${cover ? `<img class="point-cover" src="${escapeHtml(cover.src)}" alt="${escapeHtml(cover.caption)}">` : ""}
    <header class="sheet-header">
      <button class="sheet-close" id="sheetClose" aria-label="关闭详情"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div class="sheet-plan">${planName(point.plan)}</div>
      <h2 id="sheetTitle">${escapeHtml(point.name)}</h2>
      <p class="sheet-time">${escapeHtml(point.duration)}</p>
    </header>
    <div class="sheet-body">
      ${info.visitSummary ? `<p class="visit-summary">${escapeHtml(info.visitSummary)}</p>` : ""}
      ${renderNavigation(pointSource, key)}
      <section class="section">
        <div class="section-title"><h3>开放条件</h3>${info.openingStatus ? statusHtml(info.openingStatus) : ""}</div>
        <p>${escapeHtml(info.opening)}</p>
      </section>
      <section class="section"><h3>停车／取车</h3><p>${escapeHtml(info.parking)}</p></section>
      <section class="section"><h3>周边服务</h3>${renderServices(info.services)}</section>
      <section class="section"><div class="section-title"><h3>联系电话</h3><span class="section-note">紧急情况优先 110／120</span></div>${renderContactList(info.contactIds)}</section>
      ${renderGallery(point.images)}
      <details class="disclosure"><summary>原始链接<span class="summary-plus" aria-hidden="true"></span></summary><div class="disclosure-body">${renderLinks(sources)}</div></details>
    </div>
  </div>`;
  updateMarkerSelection();
  presentSheet(marker);
  if (sync) writeUrl();
  bindGallery(point.images);
}

function bindGallery(images) {
  $$(".img-btn", sheet).forEach(button => button.addEventListener("click", () => {
    const image = images[Number(button.dataset.index)];
    activeImageButton = button;
    $("#lbImg").src = image.src;
    $("#lbImg").alt = image.caption;
    $("#lbCap").textContent = image.caption;
    lightbox.showModal();
    $("#lbClose").focus({ preventScroll: true });
  }));
}

function renderPlanDetails(plan) {
  const item = execution.plans[plan];
  return `<details class="disclosure"><summary>${escapeHtml(item.title)}<span class="summary-plus" aria-hidden="true"></span></summary><div class="disclosure-body">
    <p class="plan-duration">${escapeHtml(item.duration)}</p>
    <ul class="plan-facts">${item.items.map(entry => `<li><strong>${escapeHtml(entry.label)}</strong><span>${escapeHtml(entry.value)}</span></li>`).join("")}</ul>
    <ul class="plan-notes">${item.notes.map(note => `<li>${escapeHtml(note)}</li>`).join("")}</ul>
  </div></details>`;
}

function renderChecklist(items) {
  return `<ul class="service-list">${items.map(item => `<li><span class="service-name">${escapeHtml(item.text)}</span><span class="service-detail">${escapeHtml(item.action)}</span>${statusHtml(item.status)}</li>`).join("")}</ul>`;
}

function renderTextGuide() {
  const keys = ["dongchong", "observatory", "xichong", "yangmeikeng", "nanao"];
  return `<details class="disclosure" id="textGuide"><summary>文字版节点信息<span class="summary-plus" aria-hidden="true"></span></summary><div class="disclosure-body">${keys.map(key => {
    const point = pointContent[key];
    const info = execution.points[point.id];
    return `<article class="text-node"><div class="text-node-title"><h4>${escapeHtml(point.name)}</h4><span>${escapeHtml(planName(point.plan))}</span></div>
      <p class="node-time">${escapeHtml(point.duration)}</p><p><strong>开放条件</strong>${escapeHtml(info.opening)}</p><p><strong>停车／取车</strong>${escapeHtml(info.parking)}</p>${renderContactList(info.contactIds)}</article>`;
  }).join("")}</div></details>`;
}

function openBriefing(trigger, sync = true) {
  activePoint = null;
  activePanel = "briefing";
  updateMarkerSelection();
  sheet.style.setProperty("--accent", "var(--p-common)");
  const pending = execution.checklist.filter(item => item.status.includes("待确认"));
  const updates = execution.checklist.filter(item => item.status.includes("待更新"));
  const confirmed = execution.checklist.filter(item => !item.status.includes("待确认") && !item.status.includes("待更新"));
  const outstanding = [...pending, ...updates];
  sheet.innerHTML = `<div class="sheet-inner">
    <header class="sheet-header">
      <button class="sheet-close" id="sheetClose" aria-label="关闭行前清单"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div class="sheet-plan">出行准备</div><h2 id="sheetTitle">行前清单</h2>
      <p class="sheet-time">更新于 ${escapeHtml(execution.meta.updatedAt)}</p>
    </header>
    <div class="sheet-body">
      <p class="sheet-note">${escapeHtml(execution.meta.note)}</p>
      <div class="briefing-summary" aria-label="${pending.length} 项待确认，${updates.length} 项待更新"><span><strong>${pending.length}</strong> 项待确认</span><span><strong>${updates.length}</strong> 项待更新</span></div>
      <section class="section emergency-section"><h3>紧急电话</h3>${renderContactList(["110", "120", "119", "122"])}</section>
      <section class="section"><div class="section-title"><h3>待处理</h3><span class="section-note">${outstanding.length} 项</span></div>${renderChecklist(outstanding)}</section>
      ${confirmed.length ? `<details class="disclosure"><summary>已确认（${confirmed.length}）<span class="summary-plus" aria-hidden="true"></span></summary><div class="disclosure-body">${renderChecklist(confirmed)}</div></details>` : ""}
      <details class="disclosure"><summary>景区与运营咨询<span class="summary-plus" aria-hidden="true"></span></summary><div class="disclosure-body">${renderContactList(["nanao", "dongchong", "xichong", "observatory", "nanaoVisitor", "luzui"])}</div></details>
      ${renderTextGuide()}
      ${renderPlanDetails("plan1")}${renderPlanDetails("plan2")}
      <details class="disclosure"><summary>信息来源<span class="summary-plus" aria-hidden="true"></span></summary><div class="disclosure-body">${renderLinks(execution.sources)}</div></details>
    </div>
  </div>`;
  presentSheet(trigger);
  if (sync) writeUrl();
}

sheet.addEventListener("click", event => {
  if (event.target === sheet) sheet.close();
});
sheet.addEventListener("close", () => {
  const hadPanel = Boolean(activePanel || activePoint);
  activePoint = null;
  activePanel = null;
  updateMarkerSelection();
  const element = returnFocus?.getElement?.() || returnFocus;
  element?.focus?.({ preventScroll: true });
  returnFocus = null;
  if (hadPanel) writeUrl();
});

$("#lbClose").addEventListener("click", () => lightbox.close());
lightbox.addEventListener("click", event => {
  if (event.target === lightbox || event.target.classList.contains("lightbox-inner")) lightbox.close();
});
lightbox.addEventListener("close", () => {
  activeImageButton?.focus({ preventScroll: true });
  activeImageButton = null;
});

function openHotel(hotel, marker, sync = true) {
  activePoint = null;
  activePanel = `hotel:${new URL(hotel.url).searchParams.get('hotelId')}`;
  updateMarkerSelection();
  const distance = pointContent.xichong.marker.getLatLng().distanceTo(hotel.coords) / 1000;
  sheet.style.setProperty('--accent','var(--p-common)');
  sheet.innerHTML = `<div class="sheet-inner">
    ${hotel.images?.[0] ? `<img class="point-cover" src="${escapeHtml(hotel.images[0].src)}" alt="${escapeHtml(hotel.images[0].caption)}">` : ""}
    <header class="sheet-header">
    <button class="sheet-close" id="sheetClose" aria-label="关闭详情">✕</button>
    <div class="sheet-plan">12.11 前夜住宿 · ${escapeHtml(hotel.area)}</div>
    <h2 id="sheetTitle">${escapeHtml(hotel.name)}</h2><p class="sheet-time">两间双床 · 一晚 ¥${hotel.price*2}</p></header>
    <div class="sheet-body"><p class="visit-summary">${escapeHtml(hotel.room)} · 每间两张 ${hotel.bed} 米床 · ${escapeHtml(hotel.meal)}</p>
    <section class="section"><h3>位置与次晨出发</h3><p>${escapeHtml(hotel.address)}</p><p>距西涌 P7 直线 ${distance.toFixed(1)} 公里。先到 P7 停车，再接驳到东涌。</p></section>
    <section class="section"><h3>停车与晚到入住</h3><p>${escapeHtml(hotel.parking)} · 前台${escapeHtml(hotel.front)}</p></section>
    <section class="section"><h3>房价与取消</h3><p>12 月 8 日查询 · ¥${hotel.price}/间 · ${escapeHtml(hotel.stock)}</p><p>${escapeHtml(hotel.cancel)}${hotel.cancel.endsWith('内') ? '' : ' 前'}免费取消</p></section>
    ${renderGallery(hotel.images)}
    <a class="primary-action" href="${escapeHtml(hotel.url)}" target="_blank" rel="noopener">查看携程房型与政策 ↗</a></div></div>`;
  presentSheet(marker);
  bindGallery(hotel.images);
  if(sync) writeUrl();
}
const stayMarkers = addStayMarkers(map, hotels, openHotel, markerIcon);

function applyUrlState() {
  restoringState = true;
  const params = new URLSearchParams(window.location.search);
  const plan = ["plan1", "plan2"].includes(params.get("plan")) ? params.get("plan") : "plan1";
  const requestedPoint = params.get("point");
  const key = requestedPoint === "yueliangwan" ? "nanao" : requestedPoint;
  const point = pointContent[key];
  const validPoint = point && (point.plan === "common" || point.plan === plan);
  setPlan(plan, false, false);
  const stay = stayMarkers.find(s => new URL(s.hotel.url).searchParams.get("hotelId") === params.get("hotel"));
  if (stay) openHotel(stay.hotel, stay.marker, false);
  else if (params.get("view") === "briefing") openBriefing($("#briefingBtn"), false);
  else if (validPoint) openPoint(key, point.marker, false);
  else {
    activePoint = null;
    activePanel = null;
    updateMarkerSelection();
    if (sheet.open) sheet.close();
  }
  restoringState = false;
}

window.addEventListener("popstate", applyUrlState);
applyUrlState();
fitMap(false);
updateLabelLayer();
updateRouteWeight();
map.whenReady(() => setTimeout(() => map.invalidateSize(), 0));



