import L from 'leaflet';

export function addStayMarkers(map, hotels, open, markerIcon) {
  const stays = hotels.map(hotel => {
    const title = `${hotel.area} · ${hotel.name}，查看住宿详情`;
    const marker = L.marker(hotel.coords, {
      title, riseOnHover: true,
      icon: markerIcon({plan:'lodging', name:hotel.name, number:'宿', labelOffset:[0,0]})
    });
    marker.on('add', () => marker.getElement().setAttribute('aria-label', title));
    marker.on('click', () => open(hotel, marker));
    return {hotel, marker};
  });

  for (const area of new Set(hotels.map(hotel => hotel.area))) {
    const members = stays.filter(stay => stay.hotel.area === area);
    if (members.length === 1) {
      members[0].marker.addTo(map);
      continue;
    }
    const bounds = L.latLngBounds(members.map(stay => stay.hotel.coords));
    const name = `${area} · ${members.length} 家住宿`;
    const group = L.marker(bounds.getCenter(), {
      title: `${name}，点击展开`,
      icon: markerIcon({plan:'lodging', name, number:'宿', labelOffset:[0,0]})
    });
    const maxZoom = map.getMaxZoom();
    const projected = members.map(({hotel}) => map.project(hotel.coords, maxZoom));
    const distances = projected.flatMap((point, i) => projected.slice(i + 1).map(other => point.distanceTo(other)));
    // Allow space for the 30px dots. Labels can switch sides independently.
    const snap = map.options.zoomSnap;
    const requiredZoom = map.getScaleZoom(36 / Math.max(1, Math.min(...distances)), maxZoom);
    const expandZoom = Math.min(maxZoom, Math.ceil(requiredZoom / snap) * snap);
    group.on('click', () => map.setView(bounds.getCenter(), expandZoom, {animate:false}));
    function update() {
      if (map.getZoom() < expandZoom) {
        for (const {marker} of members) marker.remove();
        group.addTo(map);
        return;
      }
      group.remove();
      const points = members.map(({hotel}) => map.latLngToContainerPoint(hotel.coords));
      members.forEach(({marker}, i) => {
        const el = marker.addTo(map).getElement();
        const width = el.querySelector('.marker-label').offsetWidth + 22;
        const point = points[i];
        const blocked = points.some(other => other.x > point.x && other.x - point.x < width + 18 && Math.abs(other.y - point.y) < 32);
        const left = blocked || point.x + width > map.getSize().x;
        el.classList.toggle('label-left', left);
        el.classList.toggle('label-above', left && point.x < width);
      });
    }
    map.whenReady(() => { update(); map.on('moveend resize',update); });
  }
  return stays;
}
