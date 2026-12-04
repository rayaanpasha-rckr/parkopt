// Parky "studio" visuals: the glowing dotted sphere (chat screen) and the light-wave ribbon (voice call).
// Both are canvas drawings driven by an energy level (0..1): louder voice or busier Parky = more motion.
// Plain script: exposes window.PS. Stops drawing when the canvas is hidden; respects reduced motion.

(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function fit(canvas) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return null;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  // Colour ramp over the sphere/waves: violet -> magenta -> hot pink -> orange.
  const STOPS = [[0, [92, 70, 255]], [0.35, [196, 52, 255]], [0.6, [255, 46, 190]], [0.82, [255, 70, 90]], [1, [255, 160, 60]]];
  function ramp(t) {
    t = Math.max(0, Math.min(1, t));
    for (let i = 1; i < STOPS.length; i++) {
      if (t <= STOPS[i][0]) {
        const [t0, a] = STOPS[i - 1], [t1, b] = STOPS[i];
        const k = (t - t0) / (t1 - t0);
        return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
      }
    }
    return STOPS[STOPS.length - 1][1];
  }

  // ------------------------------------------------ sphere: latitude rings of dots, softly lumpy, rotating
  const RINGS = 66, PER = 120;
  const pts = [];
  for (let i = 1; i < RINGS; i++) {
    const phi = (i / RINGS) * Math.PI;
    for (let j = 0; j < PER; j++) pts.push([phi, (j / PER) * Math.PI * 2 + (i % 2) * (Math.PI / PER)]);
  }

  function drawSphere(c, t, energy) {
    const { ctx, w, h } = c;
    ctx.clearRect(0, 0, w, h);
    const R = Math.min(w, h) * 0.36;
    const cx = w / 2, cy = h / 2;
    const rotY = t * (0.22 + energy * 0.5), tilt = 0.42;
    const cyT = Math.cos(tilt), syT = Math.sin(tilt);
    const amp = 0.11 + energy * 0.08;
    ctx.globalCompositeOperation = 'lighter';
    // soft inner glow
    const g = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 1.25);
    g.addColorStop(0, 'rgba(120,20,110,0.22)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    for (const [phi, th0] of pts) {
      const th = th0 + rotY;
      // lumps: petals around the equator + slow breathing
      const r = 1 + amp * Math.sin(5 * th0 + t * 0.7) * Math.sin(2 * phi) + 0.05 * Math.sin(3 * phi + t * 1.1) + energy * 0.04 * Math.sin(9 * th0 - t * 3);
      let x = r * Math.sin(phi) * Math.cos(th);
      let y = r * Math.cos(phi);
      let z = r * Math.sin(phi) * Math.sin(th);
      const y2 = y * cyT - z * syT; // tilt toward the viewer
      const z2 = y * syT + z * cyT;
      y = y2; z = z2;
      const p = 3.2 / (3.2 - z);
      const sx = cx + x * R * p, sy = cy - y * R * p;
      const rim = 1 - Math.abs(z) / r; // edges glow brighter, like the reference
      const front = z > 0 ? 1 : 0.3;
      const col = ramp(0.5 + 0.42 * (x * 0.6 - y * 0.55) + 0.08 * Math.sin(t * 0.5));
      const a = Math.min(1, (0.3 + rim * 0.55) * front + 0.05);
      ctx.fillStyle = `rgba(${col[0] | 0},${col[1] | 0},${col[2] | 0},${a.toFixed(3)})`;
      const s = (1 + rim * 0.9) * p;
      ctx.fillRect(sx, sy, s, s);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  // ------------------------------------------------ waves: a ribbon of thin lines
  const LINES = 42;
  function drawWaves(c, t, energy) {
    const { ctx, w, h } = c;
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';
    const cy = h * 0.5;
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, 'rgba(190,205,255,0.55)');
    grad.addColorStop(0.3, 'rgba(235,225,255,0.7)');
    grad.addColorStop(0.55, 'rgba(255,90,215,0.85)');
    grad.addColorStop(0.8, 'rgba(200,70,255,0.8)');
    grad.addColorStop(1, 'rgba(150,120,255,0.5)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = 1;
    const amp = h * (0.12 + energy * 0.3);
    const step = Math.max(4, w / 160);
    for (let i = 0; i < LINES; i++) {
      const k = i / (LINES - 1);
      const ph = k * 2.4;
      ctx.globalAlpha = 0.18 + 0.5 * Math.sin(k * Math.PI);
      ctx.beginPath();
      for (let x = 0; x <= w + step; x += step) {
        const u = x / w;
        const env = 0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, u * 1.05)); // calmer at the edges
        const y = cy
          + Math.sin(u * 9 + t * 1.3 + ph) * amp * 0.55 * env
          + Math.sin(u * 4.2 - t * 0.8 + ph * 1.7) * amp * 0.45 * env
          + (k - 0.5) * h * 0.22 * (0.6 + 0.4 * Math.sin(u * 6 + t));
        x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  // ------------------------------------------------ one loop for both
  const views = []; // { canvas, draw, energy: () => number, cur }
  function mount(canvas, draw, energy) { views.push({ canvas, draw, energy, cur: 0 }); }
  let t = 0, last = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    t += reduce ? 0 : dt;
    for (const v of views) {
      if (!v.canvas.offsetParent) continue; // hidden
      const c = fit(v.canvas);
      if (!c) continue;
      const target = v.energy();
      v.cur += (target - v.cur) * Math.min(1, dt * 8); // ease toward the target
      v.draw(c, t, v.cur);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  window.PS = {
    sphere: (canvas, energy) => mount(canvas, drawSphere, energy),
    waves: (canvas, energy) => mount(canvas, drawWaves, energy),
  };
})();
