// Bible Sphere — visualizes 343k cross-references as chords through a 66-slice
// sphere. Each book occupies a longitudinal slice whose width is proportional
// to its verse count. Verses are placed along the slice's centerline meridian,
// distributed by their position in the book (north pole = beginning of book,
// south pole = end). Cross-references are rendered as straight chords through
// the sphere interior, so each line emerges from one verse's surface and
// terminates on the underside of the verse it references.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const SPHERE_R = 1.0;
const POINT_BASE = SPHERE_R * 1.002; // points sit slightly above surface

const $ = id => document.getElementById(id);

async function loadJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Failed to load ${url}: ${r.status}`);
  return r.json();
}

function hsl(h, s, l) {
  const c = new THREE.Color();
  c.setHSL(h, s, l);
  return c;
}

// Build per-book slice geometry: each book gets [phiStart, phiEnd] on a
// 0..2π band. Width is proportional to verse count.
function buildSlices(books, totalVerses) {
  let phi = 0;
  const slices = [];
  for (const b of books) {
    const w = (b.verseCount / totalVerses) * Math.PI * 2;
    slices.push({ ...b, phiStart: phi, phiEnd: phi + w, phiCenter: phi + w / 2, phiWidth: w });
    phi += w;
  }
  return slices;
}

// Verse global index → (theta, phi) on the sphere.
// theta: 0 (north pole) at start of book → π (south pole) at end of book.
// phi: longitude at the slice's center.
function verseToSpherical(globalIdx, books, slices) {
  // binary search for book
  let lo = 0, hi = books.length - 1, b = books[0];
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    const bk = books[m];
    if (globalIdx < bk.bookOffset) hi = m - 1;
    else if (globalIdx >= bk.bookOffset + bk.verseCount) lo = m + 1;
    else { b = bk; break; }
  }
  const intra = globalIdx - b.bookOffset;
  // Add 0.5 so first verse isn't exactly on the pole (degenerate).
  const t = (intra + 0.5) / b.verseCount;
  // small inset from poles to avoid singular convergence visual
  const theta = 0.012 * Math.PI + t * (Math.PI * 0.976);
  const phi = slices[b.id].phiCenter;
  return { theta, phi, bookId: b.id, intra };
}

function sph2cart(theta, phi, r) {
  // theta = polar angle from north pole (0..π); phi = azimuth (0..2π).
  const sinT = Math.sin(theta);
  return new THREE.Vector3(
    r * sinT * Math.cos(phi),
    r * Math.cos(theta),
    r * sinT * Math.sin(phi)
  );
}

function globalToRef(globalIdx, books) {
  // Walk books to find which contains this verse, then which chapter.
  let book = books[0];
  for (const b of books) {
    if (globalIdx >= b.bookOffset && globalIdx < b.bookOffset + b.verseCount) { book = b; break; }
  }
  let intra = globalIdx - book.bookOffset;
  for (let c = 0; c < book.chapters.length; c++) {
    if (intra < book.chapters[c]) {
      return { name: book.name, chapter: c + 1, verse: intra + 1, abbr: book.abbr };
    }
    intra -= book.chapters[c];
  }
  return { name: book.name, chapter: book.chapters.length, verse: 1, abbr: book.abbr };
}

function refToGlobal(text, books) {
  // Accepts "John 3:16", "1 John 3.16", "Gen 1:1", "Psalm 23:1".
  const m = text.trim().match(/^([1-3]?\s*[A-Za-z]+(?:\s+of\s+\w+)?)\s*\.?\s*(\d+)\s*[:.\s]\s*(\d+)$/i);
  if (!m) return null;
  const norm = (s) => s.toLowerCase().replace(/\s+/g, '').replace(/\./g, '');
  const target = norm(m[1]);
  // Aliases for common spellings.
  const aliases = {
    psalm: 'psalms', psalms: 'psalms', song: 'songofsolomon',
    songofsolomon: 'songofsolomon', canticles: 'songofsolomon',
    revelations: 'revelation', revelation: 'revelation',
  };
  const tgtAlias = aliases[target] || target;
  for (const b of books) {
    const a = norm(b.name);
    const ab = norm(b.abbr);
    if (a === tgtAlias || ab === target || a.startsWith(tgtAlias) || ab === tgtAlias) {
      const c = parseInt(m[2], 10);
      const v = parseInt(m[3], 10);
      if (c < 1 || c > b.chapters.length) return null;
      if (v < 1 || v > b.chapters[c - 1]) return null;
      let off = 0;
      for (let i = 0; i < c - 1; i++) off += b.chapters[i];
      return b.bookOffset + off + (v - 1);
    }
  }
  return null;
}

function parseVerseClient(token, books, abbrMap) {
  const m = token.match(/^([1-3]?[A-Za-z]+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  const [, abbr, c, v] = m;
  const book = abbrMap.get(abbr);
  if (!book) return null;
  const chapter = parseInt(c, 10);
  const verse = parseInt(v, 10);
  if (chapter < 1 || chapter > book.chapters.length) return null;
  if (verse < 1 || verse > book.chapters[chapter - 1]) return null;
  let off = 0;
  for (let i = 0; i < chapter - 1; i++) off += book.chapters[i];
  return book.bookOffset + off + (verse - 1);
}

(async () => {
  const [books, refs, prophecyDoc] = await Promise.all([
    loadJSON('./data/books.json'),
    loadJSON('./data/refs.json'),
    loadJSON('./data/prophecies.json'),
  ]);
  const abbrMap = new Map(books.map(b => [b.abbr, b]));
  // Resolve prophecy items to global indices.
  const prophecies = [];
  for (const it of prophecyDoc.items) {
    const f = parseVerseClient(it.from, books, abbrMap);
    const t = parseVerseClient(it.to, books, abbrMap);
    if (f == null || t == null) {
      console.warn('Skipping prophecy:', it);
      continue;
    }
    prophecies.push({ from: f, to: t, label: it.label, cat: it.cat || 'messianic' });
  }
  console.info(`Loaded ${prophecies.length} prophecy → fulfillment edges`);
  const totalVerses = refs.totalVerses;
  const slices = buildSlices(books, totalVerses);

  // Populate book selector.
  const bookSel = $('bookSel');
  for (const b of books) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = b.name;
    bookSel.appendChild(opt);
  }

  // Three.js setup.
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x04060a);
  scene.fog = new THREE.FogExp2(0x04060a, 0.18);

  const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.01, 100);
  camera.position.set(0, 0.6, 3.0);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setClearColor(0x04060a, 1.0);
  document.body.appendChild(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 1.05;
  controls.maxDistance = 8;
  controls.rotateSpeed = 0.6;

  // Sphere shell — semi-transparent so chords inside are visible.
  const shellGeom = new THREE.SphereGeometry(SPHERE_R, 96, 64);
  const shellMat = new THREE.MeshBasicMaterial({
    color: 0x6cd6ff,
    transparent: true, opacity: 0.06,
    side: THREE.DoubleSide, depthWrite: false,
  });
  const shell = new THREE.Mesh(shellGeom, shellMat);
  scene.add(shell);

  // Slice boundary meridians.
  {
    const lineG = new THREE.BufferGeometry();
    const verts = [];
    const SEG = 64;
    for (let i = 0; i < slices.length; i++) {
      const phi = slices[i].phiStart;
      let prev = null;
      for (let s = 0; s <= SEG; s++) {
        const theta = 0.005 * Math.PI + (s / SEG) * 0.99 * Math.PI;
        const p = sph2cart(theta, phi, SPHERE_R * 1.0005);
        if (prev) verts.push(prev.x, prev.y, prev.z, p.x, p.y, p.z);
        prev = p;
      }
    }
    lineG.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const lineM = new THREE.LineBasicMaterial({ color: 0x394456, transparent: true, opacity: 0.5 });
    scene.add(new THREE.LineSegments(lineG, lineM));
  }

  // Equator + a few latitude rings as visual reference.
  {
    const lineG = new THREE.BufferGeometry();
    const verts = [];
    const SEG = 128;
    for (const t of [0.25, 0.5, 0.75]) {
      const theta = t * Math.PI;
      let prev = null;
      for (let s = 0; s <= SEG; s++) {
        const phi = (s / SEG) * Math.PI * 2;
        const p = sph2cart(theta, phi, SPHERE_R * 1.0003);
        if (prev) verts.push(prev.x, prev.y, prev.z, p.x, p.y, p.z);
        prev = p;
      }
    }
    lineG.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const lineM = new THREE.LineBasicMaterial({ color: 0x222a36, transparent: true, opacity: 0.6 });
    scene.add(new THREE.LineSegments(lineG, lineM));
  }

  // Verse points.
  const N = totalVerses;
  const positions = new Float32Array(N * 3);
  const pointColors = new Float32Array(N * 3);
  const pointBookIds = new Float32Array(N);
  const bookColors = books.map((_, i) => hsl(i / books.length, 0.65, 0.6));
  for (let i = 0; i < N; i++) {
    const sp = verseToSpherical(i, books, slices);
    const p = sph2cart(sp.theta, sp.phi, POINT_BASE);
    positions[i * 3] = p.x;
    positions[i * 3 + 1] = p.y;
    positions[i * 3 + 2] = p.z;
    const c = bookColors[sp.bookId];
    pointColors[i * 3] = c.r;
    pointColors[i * 3 + 1] = c.g;
    pointColors[i * 3 + 2] = c.b;
    pointBookIds[i] = sp.bookId;
  }

  const pointsGeom = new THREE.BufferGeometry();
  pointsGeom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  pointsGeom.setAttribute('color', new THREE.BufferAttribute(pointColors, 3));
  pointsGeom.setAttribute('aBookId', new THREE.BufferAttribute(pointBookIds, 1));

  const pointsMat = new THREE.ShaderMaterial({
    uniforms: {
      uHighlight: { value: -1.0 },     // global verse idx, -1 = none
      uHighlightBook: { value: -1.0 }, // book id, -1 = none
      uPointSize: { value: 2.4 * renderer.getPixelRatio() },
    },
    vertexShader: `
      attribute vec3 color;
      attribute float aBookId;
      varying vec3 vColor;
      varying float vIsHL;
      uniform float uHighlight;
      uniform float uHighlightBook;
      uniform float uPointSize;
      void main() {
        vColor = color;
        float isHL = 0.0;
        if (uHighlight >= 0.0 && abs(float(gl_VertexID) - uHighlight) < 0.5) isHL = 1.0;
        if (uHighlightBook >= 0.0 && abs(aBookId - uHighlightBook) < 0.5) isHL = max(isHL, 0.6);
        vIsHL = isHL;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uPointSize * (1.0 + isHL * 4.0) * (3.0 / -mv.z);
      }
    `,
    fragmentShader: `
      varying vec3 vColor;
      varying float vIsHL;
      void main() {
        vec2 d = gl_PointCoord - vec2(0.5);
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float a = smoothstep(0.25, 0.05, r2);
        vec3 c = mix(vColor, vec3(1.0), vIsHL * 0.6);
        gl_FragColor = vec4(c, a * (0.55 + vIsHL * 0.45));
      }
    `,
    transparent: true,
    depthWrite: false,
  });
  const pointsObj = new THREE.Points(pointsGeom, pointsMat);
  scene.add(pointsObj);

  // Cross-reference chords.
  // Each ref = one line segment from "from" verse to "to" verse, straight
  // through the sphere interior.
  const M = refs.count;
  const linePos = new Float32Array(M * 6);
  const lineVotes = new Float32Array(M * 2);
  const lineFrom = new Float32Array(M * 2);
  const lineTo = new Float32Array(M * 2);
  const lineBookA = new Float32Array(M * 2);
  const lineBookB = new Float32Array(M * 2);
  let maxVote = 0;
  for (let i = 0; i < M; i++) {
    const f = refs.from[i], t = refs.to[i], v = refs.votes[i];
    if (v > maxVote) maxVote = v;
    linePos[i * 6]     = positions[f * 3];
    linePos[i * 6 + 1] = positions[f * 3 + 1];
    linePos[i * 6 + 2] = positions[f * 3 + 2];
    linePos[i * 6 + 3] = positions[t * 3];
    linePos[i * 6 + 4] = positions[t * 3 + 1];
    linePos[i * 6 + 5] = positions[t * 3 + 2];
    lineVotes[i * 2] = lineVotes[i * 2 + 1] = v;
    lineFrom[i * 2] = lineFrom[i * 2 + 1] = f;
    lineTo[i * 2]   = lineTo[i * 2 + 1]   = t;
    lineBookA[i * 2] = lineBookA[i * 2 + 1] = pointBookIds[f];
    lineBookB[i * 2] = lineBookB[i * 2 + 1] = pointBookIds[t];
  }

  const linesGeom = new THREE.BufferGeometry();
  linesGeom.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
  linesGeom.setAttribute('aVotes', new THREE.BufferAttribute(lineVotes, 1));
  linesGeom.setAttribute('aFrom', new THREE.BufferAttribute(lineFrom, 1));
  linesGeom.setAttribute('aTo', new THREE.BufferAttribute(lineTo, 1));
  linesGeom.setAttribute('aBookA', new THREE.BufferAttribute(lineBookA, 1));
  linesGeom.setAttribute('aBookB', new THREE.BufferAttribute(lineBookB, 1));

  // Per-book color table as a 1D sampler of length 66 (small uniform array OK).
  const bookColorArr = new Float32Array(books.length * 3);
  bookColors.forEach((c, i) => {
    bookColorArr[i * 3]     = c.r;
    bookColorArr[i * 3 + 1] = c.g;
    bookColorArr[i * 3 + 2] = c.b;
  });

  const linesMat = new THREE.ShaderMaterial({
    uniforms: {
      uMinVotes: { value: 70.0 },
      uMaxVotes: { value: maxVote },
      uOpacity:  { value: 0.35 },
      uEnabled:  { value: 1.0 },
      uHighlight: { value: -1.0 },
      uHighlightBook: { value: -1.0 },
      uBookColors: { value: bookColorArr },
      uBookCount: { value: books.length },
    },
    vertexShader: `
      attribute float aVotes;
      attribute float aFrom;
      attribute float aTo;
      attribute float aBookA;
      attribute float aBookB;
      uniform float uMinVotes;
      uniform float uMaxVotes;
      uniform float uOpacity;
      uniform float uEnabled;
      uniform float uHighlight;
      uniform float uHighlightBook;
      uniform float uBookColors[${books.length * 3}];
      varying float vAlpha;
      varying vec3 vColor;
      vec3 getBookColor(float idx) {
        int i = int(idx + 0.5);
        for (int k = 0; k < ${books.length}; k++) {
          if (k == i) {
            return vec3(uBookColors[k*3], uBookColors[k*3+1], uBookColors[k*3+2]);
          }
        }
        return vec3(1.0);
      }
      void main() {
        // Filter by min votes — collapse below-threshold lines to origin so
        // they're invisible (alpha=0 + degenerate triangle).
        bool show = aVotes >= uMinVotes;

        // Highlight logic.
        bool selVerse = uHighlight >= 0.0 && (abs(aFrom - uHighlight) < 0.5 || abs(aTo - uHighlight) < 0.5);
        bool selBook  = uHighlightBook >= 0.0 && (abs(aBookA - uHighlightBook) < 0.5 || abs(aBookB - uHighlightBook) < 0.5);
        float anySelMode = (uHighlight >= 0.0 || uHighlightBook >= 0.0) ? 1.0 : 0.0;

        // Scale alpha by votes (log-ish).
        float vNorm = clamp(log(max(aVotes, 1.0) + 1.0) / log(uMaxVotes + 1.0), 0.0, 1.0);
        float a = uOpacity * (0.18 + 0.82 * vNorm);
        if (anySelMode > 0.5) {
          if (selVerse || selBook) {
            a = clamp(a * 4.0 + 0.25, 0.0, 1.0);
          } else {
            a *= 0.04;
          }
        }
        if (!show) a = 0.0;
        vAlpha = a * uEnabled;

        // Color: blend the two endpoint book colors for a gradient feel,
        // but each vertex gets its own endpoint color (interpolated by
        // OpenGL between vertices).
        vec3 cA = getBookColor(aBookA);
        vec3 cB = getBookColor(aBookB);
        // Slight brightening on highlight.
        vec3 endC = (gl_VertexID % 2 == 0) ? cA : cB;
        if (selVerse || selBook) endC = mix(endC, vec3(1.0), 0.4);
        vColor = endC;

        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying float vAlpha;
      varying vec3 vColor;
      void main() {
        if (vAlpha <= 0.0) discard;
        gl_FragColor = vec4(vColor, vAlpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const linesObj = new THREE.LineSegments(linesGeom, linesMat);
  scene.add(linesObj);

  // Prophetic chords: separate, more prominent layer.
  // Color = warm gold; we also slightly bow them inward through the sphere
  // by sampling along a quadratic Bezier whose control point is pulled
  // toward the sphere center, producing arcs that look like they truly pass
  // *through* the sphere rather than skim it.
  const PCATS = ['messianic', 'kingdom', 'covenant', 'judgment', 'restoration', 'eschatological'];
  const PCATCOLORS = {
    messianic:     [1.00, 0.82, 0.32],
    kingdom:       [1.00, 0.55, 0.28],
    covenant:      [0.55, 0.95, 0.65],
    judgment:      [0.95, 0.42, 0.55],
    restoration:   [0.55, 0.85, 1.00],
    eschatological:[0.85, 0.55, 1.00],
  };
  const PSEG = 24; // segments per arc

  const pCount = prophecies.length;
  const pPos = new Float32Array(pCount * PSEG * 6); // PSEG segments × 2 verts × 3
  const pCol = new Float32Array(pCount * PSEG * 6);
  const pCatId = new Float32Array(pCount * PSEG * 2);
  const pEdgeId = new Float32Array(pCount * PSEG * 2);
  const pBookA = new Float32Array(pCount * PSEG * 2);
  const pBookB = new Float32Array(pCount * PSEG * 2);

  // For per-edge picking and label lookup.
  const propEdges = []; // [{ from, to, label, cat, color }]

  for (let i = 0; i < pCount; i++) {
    const pr = prophecies[i];
    const a = new THREE.Vector3(
      positions[pr.from * 3], positions[pr.from * 3 + 1], positions[pr.from * 3 + 2]
    );
    const b = new THREE.Vector3(
      positions[pr.to * 3], positions[pr.to * 3 + 1], positions[pr.to * 3 + 2]
    );
    // Quadratic Bezier control: midpoint pulled toward center.
    const mid = a.clone().add(b).multiplyScalar(0.5);
    const ctrl = mid.clone().multiplyScalar(0.45); // pull toward center
    const col = PCATCOLORS[pr.cat] || PCATCOLORS.messianic;
    const catIdx = PCATS.indexOf(pr.cat);
    propEdges.push({ ...pr, color: col });

    let prev = a.clone();
    for (let s = 1; s <= PSEG; s++) {
      const t = s / PSEG;
      // Quadratic bezier: (1-t)^2 * A + 2(1-t)t * C + t^2 * B
      const omt = 1 - t;
      const p = new THREE.Vector3()
        .addScaledVector(a, omt * omt)
        .addScaledVector(ctrl, 2 * omt * t)
        .addScaledVector(b, t * t);
      const segIdx = i * PSEG + (s - 1);
      pPos[segIdx * 6]     = prev.x;
      pPos[segIdx * 6 + 1] = prev.y;
      pPos[segIdx * 6 + 2] = prev.z;
      pPos[segIdx * 6 + 3] = p.x;
      pPos[segIdx * 6 + 4] = p.y;
      pPos[segIdx * 6 + 5] = p.z;
      // Color tapers by depth: brighter near endpoints, slightly darker in middle.
      const depth = 1.0 - Math.abs(t - 0.5) * 2; // 0 at ends, 1 at middle
      const dim = 1.0 - depth * 0.35;
      const startDim = 1.0 - (1.0 - Math.abs((s - 1) / PSEG - 0.5) * 2) * 0.35;
      pCol[segIdx * 6]     = col[0] * startDim;
      pCol[segIdx * 6 + 1] = col[1] * startDim;
      pCol[segIdx * 6 + 2] = col[2] * startDim;
      pCol[segIdx * 6 + 3] = col[0] * dim;
      pCol[segIdx * 6 + 4] = col[1] * dim;
      pCol[segIdx * 6 + 5] = col[2] * dim;
      pCatId[segIdx * 2] = pCatId[segIdx * 2 + 1] = catIdx;
      pEdgeId[segIdx * 2] = pEdgeId[segIdx * 2 + 1] = i;
      pBookA[segIdx * 2] = pBookA[segIdx * 2 + 1] = pointBookIds[pr.from];
      pBookB[segIdx * 2] = pBookB[segIdx * 2 + 1] = pointBookIds[pr.to];
      prev = p;
    }
  }

  const pGeom = new THREE.BufferGeometry();
  pGeom.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
  pGeom.setAttribute('color', new THREE.BufferAttribute(pCol, 3));
  pGeom.setAttribute('aCat', new THREE.BufferAttribute(pCatId, 1));
  pGeom.setAttribute('aEdge', new THREE.BufferAttribute(pEdgeId, 1));
  pGeom.setAttribute('aBookA', new THREE.BufferAttribute(pBookA, 1));
  pGeom.setAttribute('aBookB', new THREE.BufferAttribute(pBookB, 1));

  const pMat = new THREE.ShaderMaterial({
    uniforms: {
      uOpacity: { value: 0.95 },
      uCatFilter: { value: -1.0 },     // -1 = all
      uEnabled: { value: 1.0 },        // 1 visible, 0 hidden
      uHighlightEdge: { value: -1.0 }, // hovered/clicked edge id
      uHighlightBook: { value: -1.0 }, // book id, -1 = none
    },
    vertexShader: `
      attribute vec3 color;
      attribute float aCat;
      attribute float aEdge;
      attribute float aBookA;
      attribute float aBookB;
      varying vec3 vColor;
      varying float vAlpha;
      uniform float uOpacity;
      uniform float uCatFilter;
      uniform float uEnabled;
      uniform float uHighlightEdge;
      uniform float uHighlightBook;
      void main() {
        float visible = uEnabled;
        if (uCatFilter >= 0.0 && abs(aCat - uCatFilter) > 0.5) visible = 0.0;
        float a = uOpacity * visible;
        bool hasEdge = uHighlightEdge >= 0.0;
        bool hasBook = uHighlightBook >= 0.0;
        bool isHL = false;
        if (hasEdge && abs(aEdge - uHighlightEdge) < 0.5) isHL = true;
        if (hasBook && (abs(aBookA - uHighlightBook) < 0.5 || abs(aBookB - uHighlightBook) < 0.5)) isHL = true;
        if (hasEdge || hasBook) {
          if (isHL) {
            a = min(1.0, a * 1.4 + 0.15);
            vColor = mix(color, vec3(1.0), 0.35);
          } else {
            a *= 0.18;
            vColor = color;
          }
        } else {
          vColor = color;
        }
        vAlpha = a;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        if (vAlpha <= 0.001) discard;
        gl_FragColor = vec4(vColor, vAlpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const pLines = new THREE.LineSegments(pGeom, pMat);
  scene.add(pLines);

  // Endpoint markers for prophecy edges (small spheres so they pop).
  const pEndGeom = new THREE.BufferGeometry();
  const pEndPos = new Float32Array(pCount * 2 * 3);
  const pEndCol = new Float32Array(pCount * 2 * 3);
  const pEndCat = new Float32Array(pCount * 2);
  const pEndEdge = new Float32Array(pCount * 2);
  const pEndBook = new Float32Array(pCount * 2); // book of THIS endpoint
  for (let i = 0; i < pCount; i++) {
    const pr = prophecies[i];
    const col = PCATCOLORS[pr.cat] || PCATCOLORS.messianic;
    const catIdx = PCATS.indexOf(pr.cat);
    for (const [k, idx] of [[0, pr.from], [1, pr.to]]) {
      const o = (i * 2 + k) * 3;
      pEndPos[o]     = positions[idx * 3];
      pEndPos[o + 1] = positions[idx * 3 + 1];
      pEndPos[o + 2] = positions[idx * 3 + 2];
      pEndCol[o]     = col[0];
      pEndCol[o + 1] = col[1];
      pEndCol[o + 2] = col[2];
      pEndCat[i * 2 + k] = catIdx;
      pEndEdge[i * 2 + k] = i;
      pEndBook[i * 2 + k] = pointBookIds[idx];
    }
  }
  pEndGeom.setAttribute('position', new THREE.BufferAttribute(pEndPos, 3));
  pEndGeom.setAttribute('color', new THREE.BufferAttribute(pEndCol, 3));
  pEndGeom.setAttribute('aCat', new THREE.BufferAttribute(pEndCat, 1));
  pEndGeom.setAttribute('aEdge', new THREE.BufferAttribute(pEndEdge, 1));
  pEndGeom.setAttribute('aBook', new THREE.BufferAttribute(pEndBook, 1));
  const pEndMat = new THREE.ShaderMaterial({
    uniforms: {
      uPointSize: { value: 5.5 * renderer.getPixelRatio() },
      uCatFilter: { value: -1.0 },
      uEnabled: { value: 1.0 },
      uHighlightEdge: { value: -1.0 },
      uHighlightBook: { value: -1.0 },
    },
    vertexShader: `
      attribute vec3 color;
      attribute float aCat;
      attribute float aEdge;
      attribute float aBook;
      varying vec3 vColor;
      varying float vA;
      uniform float uPointSize;
      uniform float uCatFilter;
      uniform float uEnabled;
      uniform float uHighlightEdge;
      uniform float uHighlightBook;
      void main() {
        float visible = uEnabled;
        if (uCatFilter >= 0.0 && abs(aCat - uCatFilter) > 0.5) visible = 0.0;
        float boost = 1.0;
        bool hasEdge = uHighlightEdge >= 0.0;
        bool hasBook = uHighlightBook >= 0.0;
        bool isHL = false;
        if (hasEdge && abs(aEdge - uHighlightEdge) < 0.5) isHL = true;
        if (hasBook && abs(aBook - uHighlightBook) < 0.5) isHL = true;
        if (hasEdge || hasBook) {
          if (isHL) boost = 1.8;
          else visible *= 0.35;
        }
        vColor = color;
        vA = visible;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = uPointSize * boost * (3.0 / -mv.z);
      }
    `,
    fragmentShader: `
      varying vec3 vColor;
      varying float vA;
      void main() {
        if (vA <= 0.0) discard;
        vec2 d = gl_PointCoord - vec2(0.5);
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float a = smoothstep(0.25, 0.0, r2);
        gl_FragColor = vec4(vColor, a * vA);
      }
    `,
    transparent: true,
    depthWrite: false,
  });
  const pEndPoints = new THREE.Points(pEndGeom, pEndMat);
  scene.add(pEndPoints);

  $('loading').remove();

  // Stats.
  const stats = $('stats');
  function updateStats() {
    const minV = parseInt($('minVotes').value, 10);
    let visible = 0;
    for (let i = 0; i < M; i++) if (refs.votes[i] >= minV) visible++;
    stats.textContent = `Visible chords: ${visible.toLocaleString()} / ${M.toLocaleString()}`;
  }
  updateStats();

  // Build adjacency: for each verse, list all (other-verse, votes) edges.
  // Used for click info and highlight info panel.
  const adjOffsets = new Int32Array(N + 1);
  for (let i = 0; i < M; i++) {
    adjOffsets[refs.from[i] + 1]++;
    adjOffsets[refs.to[i] + 1]++;
  }
  for (let i = 1; i <= N; i++) adjOffsets[i] += adjOffsets[i - 1];
  const adjVerse = new Int32Array(M * 2);
  const adjVotes = new Int32Array(M * 2);
  const adjCursor = new Int32Array(N);
  for (let i = 0; i < M; i++) {
    const f = refs.from[i], t = refs.to[i], v = refs.votes[i];
    adjVerse[adjOffsets[f] + adjCursor[f]] = t;
    adjVotes[adjOffsets[f] + adjCursor[f]] = v;
    adjCursor[f]++;
    adjVerse[adjOffsets[t] + adjCursor[t]] = f;
    adjVotes[adjOffsets[t] + adjCursor[t]] = v;
    adjCursor[t]++;
  }

  // ---- Selection state (declared early so navigateTo can use them) ----
  let selectedIdx = -1;
  let hoverIdx = -1;
  let hoverEdge = -1;

  // ---- Verse-text fetching (World English Bible via bible-api.com) ----
  const textCache = new Map();
  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  async function fetchVerseText(name, chapter, verse) {
    const key = `${name} ${chapter}:${verse}`;
    if (textCache.has(key)) return textCache.get(key);
    const url = `https://bible-api.com/${encodeURIComponent(key)}?translation=web`;
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      textCache.set(key, j);
      return j;
    } catch (e) {
      textCache.set(key, null);
      return null;
    }
  }
  function renderVerseBlock(name, chapter, verse, tag, dataPromise) {
    const ref = `${name} ${chapter}:${verse}`;
    const id = `vb_${Math.random().toString(36).slice(2, 8)}`;
    const html = `
      <div class="vt-block" id="${id}">
        ${tag ? `<div class="vt-tag">${tag}</div>` : ''}
        <div class="vt-ref">${ref}</div>
        <div class="vt-body vt-loading">Loading…</div>
      </div>
    `;
    dataPromise.then(j => {
      const el = document.getElementById(id);
      if (!el) return;
      const body = el.querySelector('.vt-body');
      body.classList.remove('vt-loading');
      if (j && j.text) {
        body.textContent = j.text.trim().replace(/\s+/g, ' ');
      } else {
        body.textContent = '(verse text unavailable)';
      }
    });
    return html;
  }
  function showVerseText(state) {
    const panel = $('verseText');
    if (!state) { panel.style.display = 'none'; return; }
    let blocks = '';
    if (state.kind === 'verse') {
      const r = globalToRef(state.idx, books);
      blocks = renderVerseBlock(r.name, r.chapter, r.verse, null, fetchVerseText(r.name, r.chapter, r.verse));
    } else if (state.kind === 'prophecy') {
      const e = prophecies[state.edgeId];
      const f = globalToRef(e.from, books);
      const t = globalToRef(e.to, books);
      blocks = renderVerseBlock(f.name, f.chapter, f.verse, 'Prophecy', fetchVerseText(f.name, f.chapter, f.verse))
             + renderVerseBlock(t.name, t.chapter, t.verse, 'Fulfillment', fetchVerseText(t.name, t.chapter, t.verse));
    }
    panel.innerHTML = blocks + `<div class="vt-trans">World English Bible · public domain</div>`;
    panel.style.display = 'block';
  }

  // ---- Navigation history ----
  const navHistory = [];
  let currentNav = null;
  function navigateTo(state, opts = {}) {
    if (!opts.fromHistory && currentNav && !navStateEqual(currentNav, state)) {
      navHistory.push(currentNav);
      if (navHistory.length > 50) navHistory.shift();
    }
    currentNav = state;
    applyNavState(state, opts);
  }
  function navStateEqual(a, b) {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'verse') return a.idx === b.idx;
    if (a.kind === 'prophecy') return a.edgeId === b.edgeId;
    return false;
  }
  function navBack() {
    if (!navHistory.length) return;
    const prev = navHistory.pop();
    currentNav = null; // prevent the navigateTo from pushing again
    navigateTo(prev, { fromHistory: true, focus: true });
  }
  function applyNavState(state, opts) {
    if (state.kind === 'verse') {
      selectedIdx = state.idx;
      pointsMat.uniforms.uHighlight.value = state.idx;
      linesMat.uniforms.uHighlight.value = state.idx;
      pointsMat.uniforms.uHighlightBook.value = -1;
      linesMat.uniforms.uHighlightBook.value = -1;
      pMat.uniforms.uHighlightBook.value = -1;
      pEndMat.uniforms.uHighlightBook.value = -1;
      pMat.uniforms.uHighlightEdge.value = -1;
      pEndMat.uniforms.uHighlightEdge.value = -1;
      bookSel.value = '-1';
      showInfo(state.idx);
      showVerseText({ kind: 'verse', idx: state.idx });
      if (opts.focus) focusVerse(state.idx);
    } else if (state.kind === 'prophecy') {
      const e = prophecies[state.edgeId];
      selectedIdx = e.from;
      pointsMat.uniforms.uHighlight.value = e.from;
      linesMat.uniforms.uHighlight.value = e.from;
      pMat.uniforms.uHighlightEdge.value = state.edgeId;
      pEndMat.uniforms.uHighlightEdge.value = state.edgeId;
      pointsMat.uniforms.uHighlightBook.value = -1;
      linesMat.uniforms.uHighlightBook.value = -1;
      pMat.uniforms.uHighlightBook.value = -1;
      pEndMat.uniforms.uHighlightBook.value = -1;
      bookSel.value = '-1';
      showProphecyInfo(state.edgeId);
      showVerseText({ kind: 'prophecy', edgeId: state.edgeId });
      if (opts.focus) focusVerse(e.from);
    }
  }

  function focusVerse(idx) {
    const target = new THREE.Vector3(
      positions[idx * 3], positions[idx * 3 + 1], positions[idx * 3 + 2]
    );
    const dist = camera.position.length();
    const camTarget = target.clone().setLength(Math.max(dist, 2.0));
    const startPos = camera.position.clone();
    const startTime = performance.now();
    const dur = 700;
    function tween() {
      const tt = Math.min(1, (performance.now() - startTime) / dur);
      const k = 1 - Math.pow(1 - tt, 3);
      camera.position.lerpVectors(startPos, camTarget, k);
      controls.target.lerpVectors(controls.target, new THREE.Vector3(0,0,0), k * 0.3);
      if (tt < 1) requestAnimationFrame(tween);
    }
    tween();
  }

  function backBarHTML() {
    if (navHistory.length === 0) return '';
    const prev = navHistory[navHistory.length - 1];
    let label = '';
    if (prev.kind === 'verse') {
      const r = globalToRef(prev.idx, books);
      label = `${r.abbr} ${r.chapter}:${r.verse}`;
    } else if (prev.kind === 'prophecy') {
      label = prophecies[prev.edgeId].label;
    }
    return `<div class="topbar"><button class="back-btn" id="navBackBtn" title="Back to ${escapeHtml(label)}">←</button><span class="small" style="color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(label)}</span></div>`;
  }
  function wireBackBtn() {
    const b = document.getElementById('navBackBtn');
    if (b) b.addEventListener('click', navBack);
  }

  // Verse info panel — shows cross-reference list. Re-renders for "+more" toggle.
  function showInfo(globalIdx, showAll = false) {
    const info = $('info');
    if (globalIdx < 0) { info.style.display = 'none'; return; }
    const r = globalToRef(globalIdx, books);
    const start = adjOffsets[globalIdx], end = adjOffsets[globalIdx + 1];
    const refsArr = [];
    for (let i = start; i < end; i++) refsArr.push([adjVerse[i], adjVotes[i]]);
    refsArr.sort((a, b) => b[1] - a[1]);
    const limit = showAll ? refsArr.length : 8;
    const items = refsArr.slice(0, limit).map(([idx, v]) => {
      const rr = globalToRef(idx, books);
      return `<div class="xref" data-idx="${idx}" style="cursor:pointer; padding:1px 0;"><span style="color:var(--accent)">${rr.abbr} ${rr.chapter}:${rr.verse}</span> <span class="small" style="margin-left:6px">${v}</span></div>`;
    }).join('');
    const more = (!showAll && refsArr.length > 8)
      ? `<div class="small more-link" style="margin-top:4px; cursor:pointer; color:var(--accent);">+ ${refsArr.length - 8} more…</div>`
      : (showAll && refsArr.length > 8
          ? `<div class="small less-link" style="margin-top:4px; cursor:pointer; color:var(--accent);">collapse</div>`
          : '');
    info.innerHTML = `
      ${backBarHTML()}
      <div class="ref">${r.name} ${r.chapter}:${r.verse}</div>
      <div class="small">${refsArr.length} cross-references</div>
      <div style="margin-top:6px; max-height:50vh; overflow-y:auto;">${items}</div>
      ${more}
    `;
    info.style.maxHeight = showAll ? '80vh' : '';
    info.style.overflow = '';
    info.style.display = 'block';
    wireBackBtn();
    info.querySelectorAll('.xref').forEach(el => {
      el.addEventListener('click', () => {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        navigateTo({ kind: 'verse', idx }, { focus: true });
      });
      el.addEventListener('mouseenter', () => { el.style.background = 'rgba(108,214,255,0.08)'; });
      el.addEventListener('mouseleave', () => { el.style.background = ''; });
    });
    const moreLink = info.querySelector('.more-link');
    if (moreLink) moreLink.addEventListener('click', () => showInfo(globalIdx, true));
    const lessLink = info.querySelector('.less-link');
    if (lessLink) lessLink.addEventListener('click', () => showInfo(globalIdx, false));
  }

  function showProphecyInfo(edgeId) {
    const e = prophecies[edgeId];
    const fr = globalToRef(e.from, books);
    const tr = globalToRef(e.to, books);
    const info = $('info');
    info.innerHTML = `
      ${backBarHTML()}
      <div class="ref">${e.label}</div>
      <div class="small" style="text-transform:capitalize">${e.cat} prophecy</div>
      <div style="margin-top:6px">
        <div class="xref" data-idx="${e.from}" style="cursor:pointer; padding:2px 0;"><span style="color:var(--accent)">${fr.name} ${fr.chapter}:${fr.verse}</span> <span class="small" style="margin-left:6px">prophecy</span></div>
        <div class="xref" data-idx="${e.to}" style="cursor:pointer; padding:2px 0;"><span style="color:var(--accent)">${tr.name} ${tr.chapter}:${tr.verse}</span> <span class="small" style="margin-left:6px">fulfillment</span></div>
      </div>
    `;
    info.style.display = 'block';
    wireBackBtn();
    info.querySelectorAll('.xref').forEach(el => {
      el.addEventListener('click', () => {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        navigateTo({ kind: 'verse', idx }, { focus: true });
      });
      el.addEventListener('mouseenter', () => { el.style.background = 'rgba(108,214,255,0.08)'; });
      el.addEventListener('mouseleave', () => { el.style.background = ''; });
    });
  }

  // Picking: convert mouse pos to ray, then find nearest verse point.
  const raycaster = new THREE.Raycaster();
  raycaster.params.Points.threshold = 0.012;
  const mouse = new THREE.Vector2();

  function pick(ev) {
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    // Try prophecy endpoints first (chunkier, more visible) when prophetic
    // layer is enabled.
    if (pEndMat.uniforms.uEnabled.value > 0.5) {
      raycaster.params.Points.threshold = 0.025;
      const ph = raycaster.intersectObject(pEndPoints, false);
      raycaster.params.Points.threshold = 0.012;
      if (ph.length) {
        const edgeId = Math.floor(ph[0].index / 2);
        return { kind: 'prophecy', edgeId, verseIdx: pEndEdge ? prophecies[edgeId].from : -1, hit: ph[0] };
      }
    }
    const hits = raycaster.intersectObject(pointsObj, false);
    if (hits.length) return { kind: 'verse', verseIdx: hits[0].index };
    return null;
  }

  renderer.domElement.addEventListener('pointermove', (ev) => {
    const r = pick(ev);
    const tip = $('tip');
    if (!r) {
      if (hoverIdx !== -1 || hoverEdge !== -1) {
        hoverIdx = -1; hoverEdge = -1;
        tip.style.display = 'none';
        pMat.uniforms.uHighlightEdge.value = (selectedIdx === -1 ? -1 : pMat.uniforms.uHighlightEdge.value);
        pEndMat.uniforms.uHighlightEdge.value = pMat.uniforms.uHighlightEdge.value;
      }
      return;
    }
    if (r.kind === 'verse') {
      hoverIdx = r.verseIdx; hoverEdge = -1;
      const ref = globalToRef(r.verseIdx, books);
      tip.textContent = `${ref.abbr} ${ref.chapter}:${ref.verse}`;
      tip.style.display = 'block';
      pMat.uniforms.uHighlightEdge.value = -1;
      pEndMat.uniforms.uHighlightEdge.value = -1;
    } else if (r.kind === 'prophecy') {
      hoverEdge = r.edgeId; hoverIdx = -1;
      const e = prophecies[r.edgeId];
      const fr = globalToRef(e.from, books);
      const tr = globalToRef(e.to, books);
      tip.innerHTML = `<b>${e.label}</b><br>${fr.abbr} ${fr.chapter}:${fr.verse} → ${tr.abbr} ${tr.chapter}:${tr.verse} <span style="color:var(--muted);margin-left:6px">${e.cat}</span>`;
      tip.style.display = 'block';
      pMat.uniforms.uHighlightEdge.value = r.edgeId;
      pEndMat.uniforms.uHighlightEdge.value = r.edgeId;
    }
    tip.style.left = `${ev.clientX}px`;
    tip.style.top  = `${ev.clientY}px`;
  });

  renderer.domElement.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const r = pick(ev);
    if (!r) return;
    if (r.kind === 'verse') {
      navigateTo({ kind: 'verse', idx: r.verseIdx });
    } else if (r.kind === 'prophecy') {
      navigateTo({ kind: 'prophecy', edgeId: r.edgeId });
    }
  });

  $('clearSel').addEventListener('click', () => {
    selectedIdx = -1;
    currentNav = null;
    navHistory.length = 0;
    pointsMat.uniforms.uHighlight.value = -1;
    linesMat.uniforms.uHighlight.value = -1;
    pointsMat.uniforms.uHighlightBook.value = -1;
    linesMat.uniforms.uHighlightBook.value = -1;
    pMat.uniforms.uHighlightEdge.value = -1;
    pEndMat.uniforms.uHighlightEdge.value = -1;
    pMat.uniforms.uHighlightBook.value = -1;
    pEndMat.uniforms.uHighlightBook.value = -1;
    bookSel.value = '-1';
    showInfo(-1);
    showVerseText(null);
  });

  // Prophetic-mode hookup.
  function applyMode() {
    const mode = $('modeSel').value;
    const catVal = $('catSel').value;
    const catIdx = catVal === 'all' ? -1 : PCATS.indexOf(catVal);
    pMat.uniforms.uCatFilter.value = catIdx;
    pEndMat.uniforms.uCatFilter.value = catIdx;
    const baseOp = parseInt($('opacity').value, 10) / 100;
    const minVotesRow = $('minVotes').closest('.row');
    const opacityRow  = $('opacity').closest('.row');
    const catRow = $('catRow');
    if (mode === 'all') {
      pMat.uniforms.uEnabled.value = 0;
      pEndMat.uniforms.uEnabled.value = 0;
      linesMat.uniforms.uEnabled.value = 1;
      linesMat.uniforms.uOpacity.value = baseOp;
      minVotesRow.style.display = '';
      opacityRow.style.display = '';
      catRow.style.display = 'none';
    } else if (mode === 'prophecy') {
      pMat.uniforms.uEnabled.value = 1;
      pEndMat.uniforms.uEnabled.value = 1;
      pMat.uniforms.uOpacity.value = 0.95;
      linesMat.uniforms.uEnabled.value = 0;
      linesMat.uniforms.uOpacity.value = 0;
      minVotesRow.style.display = 'none';
      opacityRow.style.display = 'none';
      catRow.style.display = '';
    } else { // both
      pMat.uniforms.uEnabled.value = 1;
      pEndMat.uniforms.uEnabled.value = 1;
      pMat.uniforms.uOpacity.value = 0.95;
      linesMat.uniforms.uEnabled.value = 1;
      linesMat.uniforms.uOpacity.value = baseOp * 0.4;
      minVotesRow.style.display = '';
      opacityRow.style.display = '';
      catRow.style.display = '';
    }
  }
  $('modeSel').addEventListener('change', applyMode);
  $('catSel').addEventListener('change', applyMode);
  applyMode(); // initialize

  // UI bindings.
  $('minVotes').addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10);
    linesMat.uniforms.uMinVotes.value = v;
    $('minVotesVal').textContent = v;
    updateStats();
  });
  $('opacity').addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10) / 100;
    $('opacityVal').textContent = v.toFixed(2).replace(/^0/, '');
    applyMode();
  });
  $('shell').addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10) / 100;
    shellMat.opacity = v;
    $('shellVal').textContent = v.toFixed(2).replace(/^0/, '');
  });
  bookSel.addEventListener('change', (e) => {
    const id = parseInt(e.target.value, 10);
    linesMat.uniforms.uHighlightBook.value = id;
    pointsMat.uniforms.uHighlightBook.value = id;
    pMat.uniforms.uHighlightBook.value = id;
    pEndMat.uniforms.uHighlightBook.value = id;
    if (id >= 0) {
      pointsMat.uniforms.uHighlight.value = -1;
      linesMat.uniforms.uHighlight.value = -1;
      pMat.uniforms.uHighlightEdge.value = -1;
      pEndMat.uniforms.uHighlightEdge.value = -1;
      selectedIdx = -1;
      showInfo(-1);
    }
  });
  $('search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const idx = refToGlobal(e.target.value, books);
    if (idx == null) {
      e.target.style.borderColor = '#ff5577';
      setTimeout(() => { e.target.style.borderColor = ''; }, 600);
      return;
    }
    navigateTo({ kind: 'verse', idx }, { focus: true });
  });

  // Resize.
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    pointsMat.uniforms.uPointSize.value = 2.4 * renderer.getPixelRatio();
  });

  // Render loop.
  function animate() {
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(animate);
  }
  animate();
})().catch(err => {
  console.error(err);
  $('loading').textContent = 'Error: ' + err.message;
});
