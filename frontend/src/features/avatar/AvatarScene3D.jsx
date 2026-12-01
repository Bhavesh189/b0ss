/*
  AvatarScene3D.jsx
  ---------------------------------------------------------------------------
  The 3D B0SS avatar: a hooded figure with a black visor helmet, a glowing
  eye band and a light-bar mouth. Built only from three.js primitives and
  the shaders in avatarShaders.js.

  This file is lazy-loaded by Avatar.jsx so three.js + r3f land in their own
  chunk and never slow down the first paint of the app.

  Behaviour per state
    idle      breathing, head micro-movement, blinking, glow pulse, particles,
              a rare tiny glitch
    listening head tilts, visor brightens
    thinking / searching / scanning / recon / writing
              a holographic terminal rises in front, code scrolls and types,
              the figure leans in and looks down at it
    speaking  the mouth bar follows the audio level (lip-sync)

  Performance
    - dpr capped at 1.75, a few thousand triangles in total
    - the render loop stops when the canvas is off-screen or the tab hidden
*/

import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { WORKING_STATES } from './avatarStore';
import useAudioLevel from './useAudioLevel';
import useThemeColors from './useThemeColors';
import { createTerminalPainter } from './terminalCanvas';
import {
  glowFragment,
  haloFragment,
  mouthFragment,
  pointsFragment,
  pointsVertex,
  shellFragment,
  surfaceVertex,
  uvVertex,
  visorFragment,
} from './avatarShaders';

/* ------------------------------------------------------------------------ */
/* Small helpers                                                            */
/* ------------------------------------------------------------------------ */

const damp = THREE.MathUtils.damp; // frame-rate independent lerp
const TAU = Math.PI * 2;

/** Gap (radians) left open at the front of the hood so the face shows. */
const HOOD_GAP = 1.75;

function makeShellMaterial({ base, rim, rimStrength = 0.9, rimPower = 2.4, spec = 0, shininess = 24, side }) {
  return new THREE.ShaderMaterial({
    vertexShader: surfaceVertex,
    fragmentShader: shellFragment,
    side: side ?? THREE.FrontSide,
    uniforms: {
      uBase: { value: new THREE.Color(base) },
      uRim: { value: new THREE.Color(rim) },
      uRimStrength: { value: rimStrength },
      uRimPower: { value: rimPower },
      uSpec: { value: spec },
      uShininess: { value: shininess },
      uScan: { value: 1 },
      uTime: { value: 0 },
    },
  });
}

function makeGlowMaterial(fragmentShader, vertexShader, uniforms) {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
  });
}

/* ------------------------------------------------------------------------ */
/* The figure                                                               */
/* ------------------------------------------------------------------------ */

function HackerFigure({ state, audioRef, colors }) {
  const invalidate = useThree((s) => s.invalidate);

  /* --- geometry (built once) ------------------------------------------- */
  const geometry = useMemo(() => {
    // Shoulders / cloak: a lathe profile, flattened front-to-back later.
    const profile = [
      [0.0, -1.5],
      [1.02, -1.5],
      [1.0, -1.05],
      [0.9, -0.72],
      [0.66, -0.48],
      [0.36, -0.32],
      [0.2, -0.18],
      [0.0, -0.12],
    ].map(([x, y]) => new THREE.Vector2(x, y));

    return {
      cloak: new THREE.LatheGeometry(profile, 40),
      // Hood: a sphere with the front cut away (phi gap centred on +Z).
      hood: new THREE.SphereGeometry(0.6, 40, 24, Math.PI / 2 + HOOD_GAP / 2, TAU - HOOD_GAP, 0, Math.PI * 0.72),
      // Drape from the hood down to the shoulders, also open at the front.
      drape: new THREE.CylinderGeometry(0.5, 0.78, 0.62, 40, 1, true, HOOD_GAP / 2 - 0.25, TAU - HOOD_GAP + 0.5),
      helmet: new THREE.SphereGeometry(0.4, 40, 28),
      // Visor + mouth: curved strips hugging the front of the helmet.
      visor: new THREE.CylinderGeometry(0.405, 0.405, 0.16, 40, 1, true, -1.0, 2.0),
      mouth: new THREE.CylinderGeometry(0.392, 0.392, 0.09, 32, 1, true, -0.55, 1.1),
      glow: new THREE.PlaneGeometry(0.72, 0.3),
      halo: new THREE.RingGeometry(0.78, 0.8, 96, 1),
      haloInner: new THREE.RingGeometry(0.7, 0.705, 96, 1),
      seam: new THREE.BoxGeometry(0.012, 0.36, 0.012),
    };
  }, []);

  /* --- materials -------------------------------------------------------- */
  const materials = useMemo(() => {
    const blend = THREE.NormalBlending;
    return {
      cloak: makeShellMaterial({ base: '#1a1c22', rim: colors.glow, rimStrength: 0.55, rimPower: 3.2 }),
      hood: makeShellMaterial({ base: '#1d1f26', rim: colors.glow, rimStrength: 0.75, rimPower: 3, side: THREE.DoubleSide }),
      helmet: makeShellMaterial({ base: '#07080b', rim: colors.glow, rimStrength: 0.45, rimPower: 3, spec: 0.35, shininess: 40 }),
      visor: makeGlowMaterial(visorFragment, surfaceVertex, {
        uColor: { value: new THREE.Color(colors.glow) },
        uIntensity: { value: 1 },
        uBlink: { value: 1 },
        uGlitch: { value: 0 },
        uTime: { value: 0 },
        uLook: { value: 0 },
      }),
      mouth: makeGlowMaterial(mouthFragment, surfaceVertex, {
        uColor: { value: new THREE.Color(colors.glow) },
        uLevel: { value: 0 },
        uBands: { value: new THREE.Vector3() },
        uIntensity: { value: 1 },
        uTime: { value: 0 },
      }),
      glow: makeGlowMaterial(glowFragment, uvVertex, {
        uColor: { value: new THREE.Color(colors.glow) },
        uOpacity: { value: 0.35 },
      }),
      halo: makeGlowMaterial(haloFragment, uvVertex, {
        uColor: { value: new THREE.Color(colors.accent) },
        uTime: { value: 0 },
        uSpeed: { value: 0.02 },
        uOpacity: { value: 0.45 },
      }),
      seam: new THREE.MeshBasicMaterial({ color: colors.glow, transparent: true, opacity: 0.8, blending: blend }),
    };
    // Built once; colours are pushed in by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Push theme colours into the existing materials (no shader recompiles).
  useEffect(() => {
    const glow = new THREE.Color(colors.glow);
    const accent = new THREE.Color(colors.isDark ? colors.glow : colors.accent);
    ['cloak', 'hood', 'helmet'].forEach((k) => materials[k].uniforms.uRim.value.copy(glow));
    ['visor', 'mouth', 'glow'].forEach((k) => materials[k].uniforms.uColor.value.copy(glow));
    materials.halo.uniforms.uColor.value.copy(accent);
    materials.seam.color.copy(glow);
    // On a light page the cloth reads better a touch lighter, like graphite.
    materials.cloak.uniforms.uBase.value.set(colors.isDark ? '#1a1c22' : '#2a2d35');
    materials.hood.uniforms.uBase.value.set(colors.isDark ? '#1d1f26' : '#2d3038');
    const additive = colors.isDark ? THREE.AdditiveBlending : THREE.NormalBlending;
    materials.glow.blending = additive;
    materials.halo.blending = additive;
    materials.glow.needsUpdate = true;
    materials.halo.needsUpdate = true;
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

  /* --- animation -------------------------------------------------------- */
  const rootRef = useRef(null);
  const bodyRef = useRef(null);
  const headRef = useRef(null);
  const mouthRef = useRef(null);
  const haloRef = useRef(null);

  // Mutable animation state that never triggers React renders.
  const anim = useRef({
    work: 0,
    listen: 0,
    speak: 0,
    nextBlink: 2.5,
    blinkStart: -1,
    nextGlitch: 5,
    glitchStart: -1,
  });

  useFrame(({ clock }, delta) => {
    const t = clock.elapsedTime;
    const dt = Math.min(delta, 0.1);
    const a = anim.current;
    const working = WORKING_STATES.includes(state);

    // Smoothly blend between states.
    a.work = damp(a.work, working ? 1 : 0, 4, dt);
    a.listen = damp(a.listen, state === 'listening' ? 1 : 0, 5, dt);
    a.speak = damp(a.speak, state === 'speaking' ? 1 : 0, 6, dt);

    // Blink every 2.5–6 s (eyes stay closed ~140 ms).
    if (t > a.nextBlink) {
      a.blinkStart = t;
      a.nextBlink = t + 2.5 + Math.random() * 3.5;
    }
    const sinceBlink = t - a.blinkStart;
    const blink = a.blinkStart > 0 && sinceBlink < 0.14 ? Math.abs(Math.cos((sinceBlink / 0.14) * Math.PI)) : 1;

    // A rare, tiny glitch (more frequent while working).
    if (t > a.nextGlitch) {
      a.glitchStart = t;
      a.nextGlitch = t + (working ? 2.5 : 6) + Math.random() * 5;
    }
    const glitch = a.glitchStart > 0 && t - a.glitchStart < 0.13 ? 1 : 0;

    const audio = audioRef.current;
    const level = audio.level * Math.max(a.speak, state === 'speaking' ? 1 : 0.6);

    // Body: breathing + leaning toward the terminal.
    if (rootRef.current) {
      rootRef.current.position.x = glitch ? (Math.random() - 0.5) * 0.015 : 0;
      rootRef.current.rotation.x = a.work * 0.1;
      rootRef.current.position.z = a.work * 0.06;
    }
    if (bodyRef.current) {
      const breath = Math.sin(t * 1.5);
      bodyRef.current.scale.set(1 + breath * 0.006, 1 + breath * 0.012, 0.62);
      bodyRef.current.position.y = breath * 0.006;
    }

    // Head: micro-movement, listening tilt, looking down while working.
    if (headRef.current) {
      const h = headRef.current;
      const microY = Math.sin(t * 0.45) * 0.07 + Math.sin(t * 1.3) * 0.015;
      const microX = Math.sin(t * 0.7 + 1) * 0.025;
      h.rotation.y = damp(h.rotation.y, microY * (1 - a.work * 0.6) + Math.sin(t * 2.2) * 0.04 * a.work, 6, dt);
      h.rotation.x = damp(h.rotation.x, microX + a.work * 0.22 - a.listen * 0.04 + level * 0.03, 6, dt);
      h.rotation.z = damp(h.rotation.z, a.listen * 0.16 + Math.sin(t * 0.5) * 0.01, 5, dt);
      h.position.y = 0.32 + Math.sin(t * 1.5 - 0.4) * 0.008;
    }

    // Visor.
    const pulse = 0.88 + 0.12 * Math.sin(t * 1.8);
    const visor = materials.visor.uniforms;
    visor.uTime.value = t;
    visor.uBlink.value = blink;
    visor.uGlitch.value = glitch;
    visor.uLook.value = Math.sin(t * 0.45) * 0.5 * (1 - a.work);
    visor.uIntensity.value = pulse * (1 + a.listen * 0.55 + a.work * 0.15 + a.speak * 0.15 + level * 0.35);
    materials.glow.uniforms.uOpacity.value = (colors.isDark ? 0.32 : 0.18) * visor.uIntensity.value;

    // Mouth: light bar driven by the audio level and its bands.
    const mouth = materials.mouth.uniforms;
    mouth.uTime.value = t;
    mouth.uLevel.value = level;
    mouth.uBands.value.set(audio.low * a.speak, audio.mid * a.speak, audio.high * a.speak);
    mouth.uIntensity.value = 0.55 + a.speak * 0.6 + a.listen * 0.2;
    if (mouthRef.current) mouthRef.current.scale.y = 1 + level * 0.9;

    // Shell scanlines and the HUD halo.
    ['cloak', 'hood', 'helmet'].forEach((k) => {
      materials[k].uniforms.uTime.value = t;
      materials[k].uniforms.uScan.value = 0.6 + a.work * 0.8;
    });
    materials.halo.uniforms.uTime.value = t;
    materials.halo.uniforms.uSpeed.value = 0.02 + a.work * 0.08;
    materials.halo.uniforms.uOpacity.value = (colors.isDark ? 0.4 : 0.55) + a.listen * 0.3;
    if (haloRef.current) haloRef.current.rotation.z = t * 0.05;
  });

  return (
    <group ref={rootRef}>
      {/* HUD rings behind the head */}
      <group ref={haloRef} position={[0, 0.3, -0.45]}>
        <mesh geometry={geometry.halo} material={materials.halo} />
        <mesh geometry={geometry.haloInner} material={materials.halo} rotation={[0, 0, 0.4]} />
      </group>

      {/* Shoulders / cloak */}
      <mesh ref={bodyRef} geometry={geometry.cloak} material={materials.cloak} scale={[1, 1, 0.62]} />

      {/* Chest seam lights where the cloak closes */}
      <mesh geometry={geometry.seam} material={materials.seam} position={[-0.06, -0.62, 0.34]} rotation={[0.5, 0, 0.18]} />
      <mesh geometry={geometry.seam} material={materials.seam} position={[0.06, -0.62, 0.34]} rotation={[0.5, 0, -0.18]} />

      {/* Hood drape over the shoulders */}
      <mesh geometry={geometry.drape} material={materials.hood} position={[0, -0.2, -0.02]} scale={[1, 1, 0.82]} />

      {/* Head: hood shell + helmet + visor + mouth */}
      <group ref={headRef} position={[0, 0.32, 0]}>
        <mesh geometry={geometry.hood} material={materials.hood} position={[0, 0.02, -0.04]} scale={[1, 1.12, 1.02]} rotation={[-0.12, 0, 0]} />
        <group scale={[0.9, 1.06, 0.96]}>
          <mesh geometry={geometry.helmet} material={materials.helmet} />
          <mesh geometry={geometry.visor} material={materials.visor} position={[0, 0.03, 0]} />
          <mesh ref={mouthRef} geometry={geometry.mouth} material={materials.mouth} position={[0, -0.17, 0]} />
        </group>
        {/* soft bloom in front of the visor */}
        <mesh geometry={geometry.glow} material={materials.glow} position={[0, 0.04, 0.46]} />
      </group>
    </group>
  );
}

/* ------------------------------------------------------------------------ */
/* Holographic terminal                                                     */
/* ------------------------------------------------------------------------ */

function HoloTerminal({ state, colors }) {
  const groupRef = useRef(null);
  const visible = WORKING_STATES.includes(state);
  const lastState = useRef(visible ? state : 'thinking');
  if (visible) lastState.current = state; // keep the header while fading out

  const { texture, paint, screenMat, keysMat, geo } = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 300;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    return {
      texture: tex,
      paint: createTerminalPainter(canvas),
      screenMat: new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide }),
      keysMat: new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, depthWrite: false }),
      geo: {
        screen: new THREE.PlaneGeometry(1.18, 0.69),
        keys: new THREE.PlaneGeometry(1.1, 0.42, 12, 5),
      },
    };
  }, []);

  useEffect(
    () => () => {
      texture.dispose();
      screenMat.dispose();
      keysMat.dispose();
      geo.screen.dispose();
      geo.keys.dispose();
    },
    [texture, screenMat, keysMat, geo],
  );

  const shown = useRef(0);
  const lastPaint = useRef(-1);

  useFrame(({ clock }, delta) => {
    const t = clock.elapsedTime;
    shown.current = damp(shown.current, visible ? 1 : 0, visible ? 5 : 7, Math.min(delta, 0.1));
    const s = shown.current;
    const g = groupRef.current;
    if (!g) return;
    g.visible = s > 0.01;
    if (!g.visible) return;

    // Rise + unfold with a small hologram flicker.
    const flicker = s < 0.98 ? 0.75 + Math.random() * 0.25 : 0.94 + 0.06 * Math.sin(t * 40);
    g.position.y = -0.78 + s * 0.12;
    g.scale.set(0.9 + s * 0.1, s, 1);
    screenMat.opacity = s * flicker;
    keysMat.color.set(colors.glow);
    keysMat.opacity = s * 0.35;

    // Repaint ~24 fps; plenty for text and much cheaper than every frame.
    if (t - lastPaint.current > 1 / 24) {
      lastPaint.current = t;
      paint({ time: t, state: lastState.current, glow: colors.glow, text: '#e8eaee' });
      texture.needsUpdate = true;
    }
  });

  return (
    <group ref={groupRef} position={[0, -0.7, 0.72]} visible={false}>
      {/* screen, tilted back toward the figure */}
      <mesh geometry={geo.screen} material={screenMat} rotation={[-0.16, 0, 0]} />
      {/* holographic keyboard grid */}
      <mesh geometry={geo.keys} material={keysMat} position={[0, -0.42, 0.16]} rotation={[-1.25, 0, 0]} />
    </group>
  );
}

/* ------------------------------------------------------------------------ */
/* Particles                                                                */
/* ------------------------------------------------------------------------ */

const PARTICLE_COUNT = 36;

function Particles({ colors }) {
  const dpr = useThree((s) => s.viewport.dpr);
  const { geo, mat } = useMemo(() => {
    const positions = new Float32Array(PARTICLE_COUNT * 3);
    const seeds = new Float32Array(PARTICLE_COUNT);
    for (let i = 0; i < PARTICLE_COUNT; i += 1) {
      // Keep them in a shell around the figure, not in front of the face.
      const angle = Math.random() * TAU;
      const radius = 0.85 + Math.random() * 0.6;
      positions[i * 3] = Math.cos(angle) * radius;
      positions[i * 3 + 1] = Math.random() * 2.8 - 1.4;
      positions[i * 3 + 2] = Math.sin(angle) * radius * 0.6 - 0.25;
      seeds[i] = Math.random();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    const m = new THREE.ShaderMaterial({
      vertexShader: pointsVertex,
      fragmentShader: pointsFragment,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uSize: { value: 16 },
        uPixelRatio: { value: 1 },
        uColor: { value: new THREE.Color() },
        uOpacity: { value: 0.8 },
      },
    });
    return { geo: g, mat: m };
  }, []);

  useEffect(() => {
    mat.uniforms.uColor.value.set(colors.isDark ? colors.glow : colors.accent);
    mat.blending = colors.isDark ? THREE.AdditiveBlending : THREE.NormalBlending;
    mat.needsUpdate = true;
  }, [colors, mat]);

  useEffect(
    () => () => {
      geo.dispose();
      mat.dispose();
    },
    [geo, mat],
  );

  useFrame(({ clock }) => {
    mat.uniforms.uTime.value = clock.elapsedTime;
    mat.uniforms.uPixelRatio.value = dpr;
  });

  return <points geometry={geo} material={mat} />;
}

/* ------------------------------------------------------------------------ */
/* Visibility: stop rendering when nobody can see the avatar                */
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

  // r3f deliberately forces a context loss when the canvas unmounts, so we
  // only report losses that happen while we are still mounted.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // If the GPU drops the context for real (driver reset, too many contexts),
  // tell the parent so it can fall back to the 2D avatar.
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
        camera={{ position: [0, -0.02, 4.1], fov: 32, near: 0.1, far: 20 }}
        gl={{ alpha: true, antialias: true, powerPreference: 'low-power', preserveDrawingBuffer: false }}
        onCreated={handleCreated}
        style={{ background: 'transparent' }}
      >
        <HackerFigure state={state} audioRef={audioRef} colors={colors} />
        <HoloTerminal state={state} colors={colors} />
        <Particles colors={colors} />
      </Canvas>
    </div>
  );
}
