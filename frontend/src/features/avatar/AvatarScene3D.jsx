/*
  AvatarScene3D.jsx
  ---------------------------------------------------------------------------
  The 3D B0SS avatar: a hooded operator in a glossy black mask with a
  chevron visor, headset rings and a voice grille, lit like a studio bust
  (key light + two coloured rim lights + visor bounce light).

  Everything is procedural (three.js primitives sculpted in code), so there
  are no model files to download. This file is lazy-loaded by Avatar.jsx,
  which keeps three.js out of the main bundle.

  Behaviour per state
    idle       breathing, saccade-style glances, blinking, slow motes,
               a rare one-frame glitch
    listening  head tilts toward you, visor and headset brighten
    thinking / searching / scanning / recon / writing
               a laptop rises and opens in front of the figure, the head
               looks down at it, a hologram of scrolling output floats above
               the lid, the visor runs a scan sweep, hands type
    speaking   the voice grille bars follow the real audio level per band
               (lip-sync), with small head nods on stressed syllables

  Performance
    - dpr capped by the caller, ~10k triangles in total, no post-processing
    - the render loop stops when the canvas is off-screen or the tab hidden
*/

import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { WORKING_STATES } from './avatarStore';
import useAudioLevel from './useAudioLevel';
import useThemeColors from './useThemeColors';
import { createTerminalPainter } from './terminalCanvas';
import { glowFragment, pointsFragment, pointsVertex, uvVertex, visorFragment } from './avatarShaders';

/* ------------------------------------------------------------------------ */
/* Helpers                                                                  */
/* ------------------------------------------------------------------------ */

const damp = THREE.MathUtils.damp; // frame-rate independent easing
const smooth = THREE.MathUtils.smoothstep;
const TAU = Math.PI * 2;

/** Move every vertex of a geometry through `fn`, then rebuild normals. */
function sculpt(geometry, fn) {
  const pos = geometry.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i += 1) {
    v.fromBufferAttribute(pos, i);
    fn(v);
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** Scale a vertex's horizontal distance from the Y axis. */
function scaleRadial(v, k) {
  v.x *= k;
  v.z *= k;
}

/** An emissive-looking material that ignores lights and tone mapping. */
const glowBasic = (opacity = 1) =>
  new THREE.MeshBasicMaterial({ transparent: true, opacity, toneMapped: false, depthWrite: false });

const glowSprite = () =>
  new THREE.ShaderMaterial({
    vertexShader: uvVertex,
    fragmentShader: glowFragment,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: { uColor: { value: new THREE.Color() }, uOpacity: { value: 0.3 } },
  });

/* ------------------------------------------------------------------------ */
/* Geometry (built once per mount)                                          */
/* ------------------------------------------------------------------------ */

const HOOD_GAP = 1.25; // radians left open at the front of the hood
const GRILLE_BARS = 9;

function buildGeometry() {
  // Shoulders and chest: a lathe profile, flattened front-to-back, with soft
  // vertical folds that get deeper towards the bottom.
  const torsoProfile = [
    [0.0, -1.6],
    [1.06, -1.6],
    [1.05, -1.25],
    [0.99, -0.94],
    [0.88, -0.7],
    [0.64, -0.52],
    [0.42, -0.4],
    [0.26, -0.27],
    [0.16, -0.1],
    [0.0, -0.08],
  ].map(([x, y]) => new THREE.Vector2(x, y));

  const torso = sculpt(new THREE.LatheGeometry(torsoProfile, 72), (v) => {
    const a = Math.atan2(v.x, v.z);
    const folds = 1 + 0.022 * Math.sin(a * 7 + v.y * 1.6) * smooth(-v.y, 0.5, 1.5);
    scaleRadial(v, folds);
    v.z *= 0.6;
  });

  // Hood: a closed sphere whose front is pressed inwards inside an oval,
  // which leaves a deep face opening with a soft rolled edge. The top is
  // pulled into a slight point and the hem drops and widens into a cape.
  const R = 0.6;
  const hood = sculpt(new THREE.SphereGeometry(R, 80, 56, 0, TAU, 0, Math.PI * 0.9), (v) => {
    const ny = v.y / R;
    const a = Math.atan2(v.x, v.z);
    if (ny > 0.45) {
      v.y += (ny - 0.45) * 0.18;
      v.z -= (ny - 0.45) * 0.16;
    }
    v.x *= 0.9;
    let k = 1 + 0.014 * Math.sin(a * 6 + ny * 4);
    if (ny < -0.35) {
      k += (-0.35 - ny) * 0.8;
      v.y -= (-0.35 - ny) * 0.55;
    }
    scaleRadial(v, k);
    // Face opening: an oval on the front, pushed back into a cavity.
    if (v.z > 0) {
      const ex = v.x / 0.33;
      const ey = (v.y + 0.05) / 0.47;
      const e = ex * ex + ey * ey;
      if (e < 1.25) {
        const depth = smooth(1.25 - e, 0, 0.6);
        v.z = THREE.MathUtils.lerp(v.z, -0.1, depth * 0.95);
      } else {
        v.z += 0.03 * Math.exp(-((e - 1.3) ** 2) * 18);
      }
    }
  });

  // Mask: an elongated egg with a tapered jaw.
  const mask = sculpt(new THREE.SphereGeometry(0.37, 64, 40), (v) => {
    v.x *= 0.84;
    v.z *= 0.93;
    v.y *= 1.1;
    if (v.y < 0) v.x *= 1 - (-v.y / 0.4) * 0.3;
    // A faint brow ridge just above the visor.
    v.z += 0.012 * Math.exp(-(((v.y - 0.15) / 0.04) ** 2)) * Math.max(v.z, 0) * 3;
  });

  return {
    torso,
    hood,
    mask,
    visor: new THREE.CylinderGeometry(0.356, 0.356, 0.17, 64, 1, true, -1.15, 2.3),
    grilleBar: new THREE.BoxGeometry(0.014, 0.05, 0.012),
    earCup: new THREE.CylinderGeometry(0.07, 0.07, 0.04, 32),
    earRing: new THREE.TorusGeometry(0.058, 0.007, 8, 40),
    cord: new THREE.CylinderGeometry(0.007, 0.007, 1, 8),
    aglet: new THREE.CylinderGeometry(0.011, 0.011, 0.045, 10),
    glow: new THREE.PlaneGeometry(1, 1),
    motes: buildMotes(),
  };
}

const MOTE_COUNT = 42;

function buildMotes() {
  const positions = new Float32Array(MOTE_COUNT * 3);
  const seeds = new Float32Array(MOTE_COUNT);
  for (let i = 0; i < MOTE_COUNT; i += 1) {
    // A loose shell around the figure, never in front of the face.
    const angle = Math.random() * TAU;
    const radius = 0.9 + Math.random() * 0.55;
    positions[i * 3] = Math.cos(angle) * radius;
    positions[i * 3 + 1] = Math.random() * 2.8 - 1.4;
    positions[i * 3 + 2] = Math.sin(angle) * radius * 0.5 - 0.35;
    seeds[i] = Math.random();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  return g;
}

/* ------------------------------------------------------------------------ */
/* Materials                                                                */
/* ------------------------------------------------------------------------ */

function buildMaterials() {
  // Cloth: physical material with sheen, which gives fabric its soft
  // coloured edge highlight (we tint the sheen with the theme glow).
  const cloth = new THREE.MeshPhysicalMaterial({
    color: '#16181d',
    roughness: 0.86,
    metalness: 0,
    sheen: 1,
    sheenRoughness: 0.45,
    sheenColor: new THREE.Color('#3a3f48'),
    side: THREE.DoubleSide,
  });

  // Mask: glossy black lacquer with a clear coat for sharp reflections.
  const mask = new THREE.MeshPhysicalMaterial({
    color: '#050608',
    roughness: 0.28,
    metalness: 0.35,
    clearcoat: 1,
    clearcoatRoughness: 0.12,
  });

  const metal = new THREE.MeshStandardMaterial({ color: '#23262d', roughness: 0.38, metalness: 0.75 });

  const visor = new THREE.ShaderMaterial({
    vertexShader: uvVertex,
    fragmentShader: visorFragment,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color() },
      uIntensity: { value: 1 },
      uBlink: { value: 1 },
      uLook: { value: 0 },
      uScan: { value: 0 },
      uGlitch: { value: 0 },
      uTime: { value: 0 },
    },
  });

  const motes = new THREE.ShaderMaterial({
    vertexShader: pointsVertex,
    fragmentShader: pointsFragment,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      uTime: { value: 0 },
      uSize: { value: 15 },
      uPixelRatio: { value: 1 },
      uSpeed: { value: 1 },
      uColor: { value: new THREE.Color() },
      uOpacity: { value: 0.7 },
    },
  });

  return {
    cloth,
    cord: new THREE.MeshStandardMaterial({ color: '#c9ccd3', roughness: 0.7 }),
    mask,
    metal,
    visor,
    grille: glowBasic(0.9),
    ear: glowBasic(0.9),
    visorGlow: glowSprite(),
    backGlow: glowSprite(),
    motes,
  };
}

/* ------------------------------------------------------------------------ */
/* The figure                                                               */
/* ------------------------------------------------------------------------ */

function HackerFigure({ state, audioRef, colors }) {
  const invalidate = useThree((s) => s.invalidate);
  const dpr = useThree((s) => s.viewport.dpr);
  const geometry = useMemo(buildGeometry, []);
  const materials = useMemo(buildMaterials, []);

  // Push theme colours into the existing materials (no shader recompiles).
  useEffect(() => {
    const glow = new THREE.Color(colors.glow);
    const light = !colors.isDark;
    materials.cloth.color.set(light ? '#2c3038' : '#1c1f26');
    // a neutral sheen; the coloured edge comes from the rim lights
    materials.cloth.sheenColor.set(light ? '#4a4f5a' : '#3b404a');
    materials.visor.uniforms.uColor.value.copy(glow);
    materials.grille.color.copy(glow);
    materials.ear.color.copy(glow);
    materials.visorGlow.uniforms.uColor.value.copy(glow);
    materials.backGlow.uniforms.uColor.value.copy(light ? new THREE.Color(colors.accent) : glow);
    materials.motes.uniforms.uColor.value.copy(light ? new THREE.Color(colors.accent) : glow);
    // Additive glow looks great on dark pages but washes out on light ones.
    const blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
    ['visorGlow', 'backGlow', 'motes'].forEach((key) => {
      materials[key].blending = blending;
      materials[key].needsUpdate = true;
    });
    invalidate();
  }, [colors, materials, invalidate]);

  // Free GPU memory on unmount.
  useEffect(
    () => () => {
      Object.values(geometry).forEach((g) => g.dispose());
      Object.values(materials).forEach((m) => m.dispose());
    },
    [geometry, materials],
  );

  // Grille bar layout: an arc hugging the lower mask.
  const grille = useMemo(
    () =>
      Array.from({ length: GRILLE_BARS }, (_, i) => {
        const u = i / (GRILLE_BARS - 1) - 0.5; // -0.5..0.5
        const angle = u * 1.05;
        return { angle, u, position: [Math.sin(angle) * 0.258, -0.172, Math.cos(angle) * 0.318] };
      }),
    [],
  );

  const refs = {
    root: useRef(null),
    torso: useRef(null),
    hood: useRef(null),
    head: useRef(null),
    visorLight: useRef(null),
    bars: useRef([]),
  };

  // Mutable animation state; never causes React renders.
  const anim = useRef({
    work: 0,
    listen: 0,
    speak: 0,
    look: 0,
    lookTarget: 0,
    pitchTarget: 0,
    nextLook: 1.5,
    nextBlink: 2.2,
    blinkStart: -1,
    nextGlitch: 6,
    glitchStart: -1,
  });

  useFrame(({ clock }, delta) => {
    const t = clock.elapsedTime;
    const dt = Math.min(delta, 0.1);
    const a = anim.current;
    const working = WORKING_STATES.includes(state);

    a.work = damp(a.work, working ? 1 : 0, 3.5, dt);
    a.listen = damp(a.listen, state === 'listening' ? 1 : 0, 5, dt);
    a.speak = damp(a.speak, state === 'speaking' ? 1 : 0, 6, dt);

    // Saccades: every few seconds pick a new place to glance at.
    if (t > a.nextLook) {
      a.lookTarget = (Math.random() - 0.5) * (working ? 0.5 : 1.2);
      a.pitchTarget = (Math.random() - 0.5) * 0.08;
      a.nextLook = t + 1.6 + Math.random() * 3.2;
    }
    a.look = damp(a.look, a.lookTarget, 7, dt);

    // Blink every 2–6 s, ~150 ms long, occasionally a double blink.
    if (t > a.nextBlink) {
      a.blinkStart = t;
      a.nextBlink = t + (Math.random() < 0.15 ? 0.3 : 2 + Math.random() * 4);
    }
    const sinceBlink = t - a.blinkStart;
    const blink = a.blinkStart > 0 && sinceBlink < 0.15 ? Math.abs(Math.cos((sinceBlink / 0.15) * Math.PI)) : 1;

    // A rare one-frame glitch (a little more often while working).
    if (t > a.nextGlitch) {
      a.glitchStart = t;
      a.nextGlitch = t + (working ? 3 : 7) + Math.random() * 6;
    }
    const glitch = a.glitchStart > 0 && t - a.glitchStart < 0.12 ? 1 : 0;

    const audio = audioRef.current;
    const level = audio.level * (0.4 + a.speak * 0.6);
    const breath = Math.sin(t * 1.35);

    const { root, torso, hood, head, visorLight, bars } = refs;
    if (root.current) {
      root.current.position.x = glitch ? (Math.random() - 0.5) * 0.02 : 0;
      root.current.rotation.x = a.work * 0.06;
    }
    if (torso.current) {
      torso.current.scale.set(1 + breath * 0.007, 1 + breath * 0.013, 1);
      torso.current.position.y = breath * 0.006;
    }

    if (head.current) {
      const h = head.current;
      const yaw = a.look * 0.35 * (1 - a.work * 0.7) + Math.sin(t * 2.1) * 0.03 * a.work;
      const pitch = a.pitchTarget + a.work * 0.26 - a.listen * 0.05 + level * 0.06 + Math.sin(t * 0.8) * 0.012;
      h.rotation.y = damp(h.rotation.y, yaw, 5, dt);
      h.rotation.x = damp(h.rotation.x, pitch, 6, dt);
      h.rotation.z = damp(h.rotation.z, a.listen * 0.12 - a.look * 0.04, 4, dt);
      h.position.y = 0.33 + breath * 0.008;
      // The hood follows the head loosely, like fabric would.
      if (hood.current) {
        hood.current.rotation.y = damp(hood.current.rotation.y, h.rotation.y * 0.55, 4, dt);
        hood.current.rotation.x = damp(hood.current.rotation.x, h.rotation.x * 0.45, 4, dt);
        hood.current.rotation.z = damp(hood.current.rotation.z, h.rotation.z * 0.5, 4, dt);
        hood.current.position.y = h.position.y;
      }
    }

    // Visor.
    const pulse = 0.9 + 0.1 * Math.sin(t * 1.7);
    const intensity = pulse * (1 + a.listen * 0.5 + a.work * 0.2 + level * 0.6);
    const vu = materials.visor.uniforms;
    vu.uTime.value = t;
    vu.uBlink.value = blink;
    vu.uGlitch.value = glitch;
    vu.uLook.value = a.look * (1 - a.work) - a.work * 0.1;
    vu.uScan.value = a.work;
    vu.uIntensity.value = intensity;
    materials.visorGlow.uniforms.uOpacity.value = (colors.isDark ? 0.3 : 0.16) * intensity;
    materials.backGlow.uniforms.uOpacity.value = (colors.isDark ? 0.16 : 0.12) * (1 + a.listen * 0.6 + a.work * 0.3);
    if (visorLight.current) visorLight.current.intensity = 0.5 * intensity;

    // Voice grille: each bar follows a band, the middle ones the loudest.
    const bands = [audio.low, audio.mid, audio.high];
    bars.current.forEach((bar, i) => {
      if (!bar) return;
      const { u } = grille[i];
      const centre = 1 - Math.abs(u) * 1.4;
      const band = bands[Math.min(2, Math.floor(Math.abs(u) * 6))] ?? 0;
      const target = 0.3 + a.speak * (band * 2.4 + level * 2) * Math.max(centre, 0.3) + Math.sin(t * 3 + i) * 0.04;
      bar.scale.y = damp(bar.scale.y, target, 18, dt);
    });
    materials.grille.opacity = 0.35 + a.speak * 0.55 + a.listen * 0.15;
    materials.ear.opacity = 0.45 + a.listen * 0.5 + a.work * 0.25 + 0.1 * Math.sin(t * 2.4);

    // Motes drift faster while working or listening.
    const mu = materials.motes.uniforms;
    mu.uTime.value = t;
    mu.uPixelRatio.value = dpr;
    mu.uSpeed.value = 1 + a.work * 1.8 + a.listen * 0.8;
  });

  return (
    <group ref={refs.root}>
      {/* soft halo of the theme colour behind the head */}
      <mesh geometry={geometry.glow} material={materials.backGlow} position={[0, 0.25, -0.9]} scale={[2.6, 2.6, 1]} />
      <points geometry={geometry.motes} material={materials.motes} />

      <mesh ref={refs.torso} geometry={geometry.torso} material={materials.cloth} />

      <group ref={refs.hood} position={[0, 0.33, 0]}>
        <mesh geometry={geometry.hood} material={materials.cloth} position={[0, 0.02, -0.02]} rotation={[-0.08, 0, 0]} />
        {/* hoodie drawstrings with glowing tips */}
        {[-1, 1].map((side) => (
          <group key={side} position={[side * 0.13, -0.5, 0.5]} rotation={[0.18, 0, side * -0.04]}>
            <mesh geometry={geometry.cord} material={materials.cord} position={[0, -0.17, 0]} scale={[1, 0.34, 1]} />
            <mesh geometry={geometry.aglet} material={materials.ear} position={[0, -0.36, 0]} />
          </group>
        ))}
      </group>

      <group ref={refs.head} position={[0, 0.33, 0]}>
        <mesh geometry={geometry.mask} material={materials.mask} position={[0, 0, 0.03]} />
        <group position={[0, 0, 0.03]}>
          <mesh geometry={geometry.visor} material={materials.visor} position={[0, 0.05, 0]} scale={[0.9, 1, 1]} />
          {grille.map((bar, i) => (
            <mesh
              key={i}
              ref={(el) => {
                refs.bars.current[i] = el;
              }}
              geometry={geometry.grilleBar}
              material={materials.grille}
              position={bar.position}
              rotation={[0.25, bar.angle, 0]}
            />
          ))}
          {/* headset: dark cups with a glowing ring */}
          {[-1, 1].map((side) => (
            <group key={side} position={[side * 0.3, 0.02, -0.02]} rotation={[0, 0, Math.PI / 2]}>
              <mesh geometry={geometry.earCup} material={materials.metal} />
              <mesh geometry={geometry.earRing} material={materials.ear} position={[0, side * 0.021, 0]} rotation={[Math.PI / 2, 0, 0]} />
            </group>
          ))}
        </group>
        <mesh geometry={geometry.glow} material={materials.visorGlow} position={[0, 0.06, 0.42]} scale={[0.95, 0.42, 1]} />
        {/* the visor lights the inside of the hood */}
        <pointLight ref={refs.visorLight} color={colors.glow} position={[0, 0.05, 0.5]} distance={0.9} decay={2} intensity={0.5} />
      </group>
    </group>
  );
}

/* ------------------------------------------------------------------------ */
/* Laptop + hologram (appears while working)                               */
/* ------------------------------------------------------------------------ */

function Workstation({ state, colors }) {
  const groupRef = useRef(null);
  const lidRef = useRef(null);
  const holoRef = useRef(null);
  const screenLightRef = useRef(null);
  const handsRef = useRef([]);
  const visible = WORKING_STATES.includes(state);
  const lastState = useRef(visible ? state : 'thinking');
  if (visible) lastState.current = state; // keep the header while closing

  const parts = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 300;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    return {
      canvas,
      texture,
      paint: createTerminalPainter(canvas),
      geo: {
        base: new THREE.BoxGeometry(1.0, 0.04, 0.62),
        lid: new THREE.BoxGeometry(1.0, 0.62, 0.028),
        keys: new THREE.PlaneGeometry(0.86, 0.34, 14, 5),
        holo: new THREE.PlaneGeometry(0.84, 0.29),
        logoRing: new THREE.TorusGeometry(0.05, 0.008, 8, 40),
        logoCursor: new THREE.BoxGeometry(0.024, 0.04, 0.004),
        edge: new THREE.BoxGeometry(0.98, 0.006, 0.03),
        sleeve: new THREE.CylinderGeometry(0.07, 0.1, 1, 20, 1, true),
        hand: new THREE.SphereGeometry(1, 20, 14),
      },
      mat: {
        shell: new THREE.MeshStandardMaterial({ color: '#3a3e47', roughness: 0.32, metalness: 0.45 }),
        keys: new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, toneMapped: false, depthWrite: false }),
        holo: new THREE.MeshBasicMaterial({ map: texture, transparent: true, toneMapped: false, depthWrite: false, side: THREE.DoubleSide }),
        logo: glowBasic(1),
        sleeve: new THREE.MeshPhysicalMaterial({ color: '#16181d', roughness: 0.85, sheen: 1, sheenRoughness: 0.5, sheenColor: new THREE.Color('#333842'), side: THREE.DoubleSide }),
        glove: new THREE.MeshStandardMaterial({ color: '#0d0e11', roughness: 0.55, metalness: 0.2 }),
      },
    };
  }, []);

  useEffect(
    () => () => {
      parts.texture.dispose();
      Object.values(parts.geo).forEach((g) => g.dispose());
      Object.values(parts.mat).forEach((m) => m.dispose());
    },
    [parts],
  );

  useEffect(() => {
    const glow = new THREE.Color(colors.glow);
    parts.mat.keys.color.copy(glow);
    parts.mat.logo.color.copy(glow);
    parts.mat.sleeve.sheenColor.copy(glow).multiplyScalar(0.4);
    if (screenLightRef.current) screenLightRef.current.color.copy(glow);
  }, [colors, parts]);

  // Arms: from each shoulder to a hand resting on the keyboard.
  const arms = useMemo(
    () =>
      [-1, 1].map((side) => {
        const from = new THREE.Vector3(side * 0.6, -0.78, 0.05);
        const to = new THREE.Vector3(side * 0.24, -0.97, 0.6);
        const dir = to.clone().sub(from);
        return {
          side,
          hand: to,
          mid: from.clone().add(to).multiplyScalar(0.5),
          length: dir.length(),
          quat: new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()),
        };
      }),
    [],
  );

  const shown = useRef(0);
  const lastPaint = useRef(-1);

  useFrame(({ clock }, delta) => {
    const t = clock.elapsedTime;
    shown.current = damp(shown.current, visible ? 1 : 0, visible ? 3.2 : 5, Math.min(delta, 0.1));
    const s = shown.current;
    const g = groupRef.current;
    if (!g) return;
    g.visible = s > 0.01;
    if (!g.visible) return;

    const rise = smooth(s, 0, 0.6);
    const open = smooth(s, 0.35, 1);
    g.position.y = -0.45 * (1 - rise);

    // Lid opens from flat (-90deg) to slightly past upright.
    if (lidRef.current) lidRef.current.rotation.x = THREE.MathUtils.lerp(-Math.PI / 2, 0.2, open);

    // Hologram unfolds once the lid is up, with a little flicker.
    if (holoRef.current) {
      const h = smooth(s, 0.7, 1);
      holoRef.current.scale.set(0.85 + h * 0.15, Math.max(h, 0.001), 1);
      parts.mat.holo.opacity = h * (h < 0.98 ? 0.6 + Math.random() * 0.3 : 0.86 + 0.06 * Math.sin(t * 37));
    }
    parts.mat.keys.opacity = open * 0.35;
    if (screenLightRef.current) screenLightRef.current.intensity = open * (1.4 + 0.25 * Math.sin(t * 9));

    // Typing: each hand taps on its own rhythm.
    handsRef.current.forEach((hand, i) => {
      if (!hand) return;
      const tap = Math.max(0, Math.sin(t * (13 + i * 3) + i * 1.7)) ** 3;
      hand.position.y = arms[i].hand.y + 0.02 - tap * 0.018 * open;
    });

    // Repaint the terminal ~20 fps; plenty for text and far cheaper.
    if (t - lastPaint.current > 1 / 20) {
      lastPaint.current = t;
      parts.paint({ time: t, state: lastState.current, glow: colors.glow, text: '#e8eaee' });
      parts.texture.needsUpdate = true;
    }
  });

  return (
    <group ref={groupRef} visible={false}>
      {arms.map((arm, i) => (
        <group key={arm.side}>
          <mesh geometry={parts.geo.sleeve} material={parts.mat.sleeve} position={arm.mid} quaternion={arm.quat} scale={[1, arm.length, 1]} />
          <mesh
            ref={(el) => {
              handsRef.current[i] = el;
            }}
            geometry={parts.geo.hand}
            material={parts.mat.glove}
            position={arm.hand}
            scale={[0.075, 0.04, 0.095]}
          />
        </group>
      ))}

      <group position={[0, -1.02, 0.62]}>
        <mesh geometry={parts.geo.base} material={parts.mat.shell} />
        <mesh geometry={parts.geo.keys} material={parts.mat.keys} position={[0, 0.022, -0.04]} rotation={[-Math.PI / 2, 0, 0]} />
        {/* lid hinges on the edge nearest the camera; we see its back */}
        <group ref={lidRef} position={[0, 0.02, 0.31]}>
          <mesh geometry={parts.geo.lid} material={parts.mat.shell} position={[0, 0.31, 0]} />
          {/* B0SS mark on the back of the lid: a "0" and a cursor block */}
          <mesh geometry={parts.geo.logoRing} material={parts.mat.logo} position={[-0.012, 0.33, 0.016]} scale={[0.8, 1, 1]} />
          <mesh geometry={parts.geo.logoCursor} material={parts.mat.logo} position={[0.05, 0.31, 0.016]} />
          {/* screen glow leaking over the top edge of the lid */}
          <mesh geometry={parts.geo.edge} material={parts.mat.logo} position={[0, 0.62, -0.004]} />
          {/* screen light falling back onto the mask and hands */}
          <pointLight ref={screenLightRef} position={[0, 0.35, -0.3]} distance={2.2} decay={2} intensity={0} />
        </group>
        <mesh ref={holoRef} geometry={parts.geo.holo} material={parts.mat.holo} position={[0, 0.84, 0.36]} />
      </group>
    </group>
  );
}

/* ------------------------------------------------------------------------ */
/* Lights                                                                   */
/* ------------------------------------------------------------------------ */

function StudioLights({ colors }) {
  const rim = colors.isDark ? colors.glow : colors.accent;
  return (
    <>
      <ambientLight intensity={0.12} />
      <hemisphereLight args={['#c9d0de', '#08090b', 0.45]} />
      {/* key: soft, cool white from upper left */}
      <directionalLight position={[-2.6, 3, 4]} intensity={3} color="#e8ecf6" />
      {/* two rim lights from behind carve the silhouette in the theme colour */}
      <directionalLight position={[2.8, 1.6, -3]} intensity={1.8} color={rim} />
      <directionalLight position={[-2.8, 0.4, -3]} intensity={1.2} color={rim} />
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* Visibility: stop rendering when nobody can see the avatar               */
/* ------------------------------------------------------------------------ */

function useIsVisible(ref) {
  const [onScreen, setOnScreen] = useState(true);
  const [tabVisible, setTabVisible] = useState(() => typeof document === 'undefined' || !document.hidden);

  useEffect(() => {
    const el = ref.current;
    let observer;
    if (el && 'IntersectionObserver' in window) {
      observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting), { rootMargin: '64px' });
      observer.observe(el);
    }
    const onVisibility = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ref]);

  return onScreen && tabVisible;
}

/* ------------------------------------------------------------------------ */
/* Public scene                                                             */
/* ------------------------------------------------------------------------ */

/**
 * @param {{ state: string, streaming?: boolean, paused?: boolean, onContextLost?: () => void }} props
 */
export default function AvatarScene3D({ state = 'idle', streaming = false, paused = false, onContextLost }) {
  const wrapperRef = useRef(null);
  const visible = useIsVisible(wrapperRef);
  const active = visible && !paused;
  const colors = useThemeColors();
  const audioRef = useAudioLevel({ state, streaming, enabled: active });

  // r3f forces a context loss when the canvas unmounts, so only losses that
  // happen while we are still mounted are real.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // If the GPU drops the context for real, let the parent fall back to 2D.
  const handleCreated = ({ gl }) => {
    gl.domElement.addEventListener(
      'webglcontextlost',
      () => {
        if (mountedRef.current) onContextLost?.();
      },
      { once: true },
    );
  };

  return (
    <div ref={wrapperRef} className="b0ss-avatar__scene" aria-hidden="true">
      <Canvas
        dpr={[1, 1.75]}
        frameloop={active ? 'always' : 'never'}
        camera={{ position: [0, -0.12, 4.3], fov: 32, near: 0.1, far: 20 }}
        gl={{ alpha: true, antialias: true, powerPreference: 'low-power', preserveDrawingBuffer: false }}
        onCreated={handleCreated}
        style={{ background: 'transparent' }}
      >
        <StudioLights colors={colors} />
        <HackerFigure state={state} audioRef={audioRef} colors={colors} />
        <Workstation state={state} colors={colors} />
      </Canvas>
    </div>
  );
}
