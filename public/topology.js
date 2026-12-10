const colors = { tx: '#5de9b2', rx: '#79bbff', robot: '#ffbe77' };

export function mountTopology(canvas) {
  let view, zoom = 1;
  const ctx = canvas.getContext('2d');

  function draw() {
    if (!view || !canvas.clientWidth) return;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const locations = view.devices.filter(d => d.position);
    const scene = view.scenario_data;
    const walls = [
      ...(scene?.vert_walls ?? []).map(([x,y1,y2]) => [[x,y1],[x,y2]]),
      ...(scene?.hori_walls ?? []).map(([y,x1,x2]) => [[x1,y],[x2,y]])
    ];
    let left=Infinity, right=-Infinity, bottom=Infinity, top=-Infinity;
    function include([px,py]) {
      left=Math.min(left,px); right=Math.max(right,px); bottom=Math.min(bottom,py); top=Math.max(top,py);
    }
    locations.forEach(d => include(d.position));
    walls.forEach(w => w.forEach(include));
    for (const [x1,x2,y1,y2] of scene?.invalid_block ?? []) { include([x1,y1]); include([x2,y2]); }
    if (left===Infinity) { include([-1,-1]); include([1,1]); }
    const cx = (left + right) / 2, cy = (bottom + top) / 2;
    const scale = Math.min((width - 68) / Math.max(2, right - left), (height - 86) / Math.max(2, top - bottom)) * zoom;
    if (!Number.isFinite(scale) || scale <= 0) return;
    const x = value => width / 2 + (value - cx) * scale;
    const y = value => height / 2 - (value - cy) * scale;
    const line = (points, color, dash = [], weight = 1) => {
      ctx.beginPath();
      points.forEach(([px, py], i) => i ? ctx.lineTo(px, py) : ctx.moveTo(px, py));
      ctx.strokeStyle = color; ctx.lineWidth = weight; ctx.setLineDash(dash); ctx.stroke(); ctx.setLineDash([]);
    };
    const circle = (px, py, radius, color, fill = false) => {
      ctx.beginPath(); ctx.arc(px, py, radius, 0, Math.PI * 2);
      if (fill) { ctx.fillStyle = color; ctx.fill(); }
      else { ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke(); }
    };
    ctx.font = '10px Consolas, monospace';
    const grid = 2 ** Math.round(Math.log2(42 / scale));
    // Index from the viewport edge to keep the grid loop bounded at large coordinates.
    const gridX = (width / 2 - (cx % grid) * scale) % (grid * scale);
    const gridY = (height / 2 + (cy % grid) * scale) % (grid * scale);
    for (let px = gridX - grid * scale; px < width; px += grid * scale) {
      line([[px, 0], [px, height]], '#264547');
      if (px > 33 && px < width - 40) {
        ctx.fillStyle = '#759596'; ctx.fillText(Number((cx + (px - width / 2) / scale).toFixed(2)), px + 4, height - 8);
      }
      for (let py = gridY; py < height; py += grid * scale) {
        line([[px - 2, py], [px + 2, py]], '#40605f'); line([[px, py - 2], [px, py + 2]], '#40605f');
      }
    }
    for (let py = gridY - grid * scale; py < height; py += grid * scale) {
      line([[0, py], [width, py]], '#264547');
      if (py > 45 && py < height - 28) {
        ctx.fillStyle = '#759596'; ctx.fillText(Number((cy - (py - height / 2) / scale).toFixed(2)), 9, py - 4);
      }
    }
    ctx.fillStyle = '#9ab6b3'; ctx.fillText('X (m)', width - 38, height - 8);
    ctx.fillText('Y (m)', 8, 15);
    for (const [x1,x2,y1,y2] of scene?.invalid_block ?? []) {
      ctx.fillStyle = 'rgba(185,208,203,.26)'; ctx.fillRect(x(x1),y(y2),x(x2)-x(x1),y(y1)-y(y2));
    }
    for (const wall of walls) line(wall.map(([px,py]) => [x(px),y(py)]),'#bfd0c9',[],2);
    const tx = locations.find(d => d.role === 'tx');
    if (tx) {
      const [px, py] = [x(tx.position[0]), y(tx.position[1])];
      [26, 43, 60].forEach((r, i) => circle(px, py, r, ['#407563', '#315d52', '#294d46'][i]));
      locations.filter(d => d.role === 'rx').forEach(d =>
        line([[px, py], [x(d.position[0]), y(d.position[1])]], '#74c3af', [5, 5]));
    }
    function marker(px, py, role, name, override) {
      const color = override || colors[role];
      ctx.fillStyle = '#173437'; ctx.fillRect(px - 10, py - 10, 20, 20);
      ctx.lineWidth = 1.5; ctx.strokeStyle = color;
      if (role === 'tx') { circle(px, py, 11, color); circle(px, py, 4, color, true); }
      else if (role === 'rx') { ctx.strokeRect(px - 8, py - 8, 16, 16); ctx.fillStyle = color; ctx.fillRect(px - 3, py - 3, 6, 6); }
      else { line([[px, py-10], [px+10, py], [px, py+10], [px-10, py], [px, py-10]], color, [], 2); circle(px, py, 2.6, color, true); }
      ctx.font = 'bold 11px Consolas, monospace';
      const label = name.length > 18 ? name.slice(0, 16) + '…' : name;
      const w = ctx.measureText(label).width + 12;
      const preferLeft = role === 'rx' && px - w - 14 >= 0;
      const lx = preferLeft || px + 14 + w > width ? px - 14 - w : px + 14;
      ctx.fillStyle = '#163235'; ctx.fillRect(lx, py - 10, w, 20);
      ctx.fillStyle = color; ctx.fillText(label, lx + 6, py + 4);
    }
    if (view.plan?.modal?.includes('robot') && view.plan.robot) {
      const span = Math.max(2, right - left, top - bottom);
      const route = [[cx-span*.24, cy-span*.1], [cx-span*.08, cy-span*.1], [cx+span*.1, cy+span*.13], [cx+span*.24, cy+span*.13]];
      line(route.map(([px, py]) => [x(px), y(py)]), '#dda464', [3, 4], 1.5);
      const elapsed = view.active ? Math.max(0, (Date.now() - Date.parse(view.active.started_at)) / 1000) : 0;
      const lengths = route.slice(1).map(([px, py], i) => Math.hypot(px - route[i][0], py - route[i][1]));
      const total = lengths.reduce((a, b) => a + b, 0);
      let distance = elapsed * view.plan.robot.velocity % (2 * total);
      if (distance > total) distance = 2 * total - distance;
      let i = 0;
      while (i < lengths.length - 1 && distance > lengths[i]) distance -= lengths[i++];
      const t = distance / lengths[i];
      marker(x(route[i][0] + (route[i+1][0]-route[i][0])*t), y(route[i][1] + (route[i+1][1]-route[i][1])*t), 'robot', 'ROBOT');
    }
    for (const d of locations) marker(x(d.position[0]), y(d.position[1]), d.role, d.rx_alias ? d.rx_alias.toUpperCase()+' ('+d.id+')' : d.node.toUpperCase(),
      d.live?.stalled || d.status === 'error' ? '#ff8b78' : d.online === false ? '#a2ada9' : undefined);
  }
  new ResizeObserver(draw).observe(canvas);
  canvas.closest('details')?.addEventListener('toggle',draw);
  window.addEventListener('resize',draw);
  const zoomOut = document.querySelector('#zoom-out'), zoomIn = document.querySelector('#zoom-in');
  function setZoom(value) {
    zoom = Math.min(4, Math.max(.5, value)); zoomOut.disabled = zoom <= .5; zoomIn.disabled = zoom >= 4; draw();
  }
  zoomOut.onclick = () => setZoom(zoom / 1.25);
  zoomIn.onclick = () => setZoom(zoom * 1.25);
  document.querySelector('#fit').onclick = () => setZoom(1);
  return state => { if (view?.revision !== state.revision) setZoom(1); view = state; draw(); };
}
