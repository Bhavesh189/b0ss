/*
  avatarShaders.js
  ---------------------------------------------------------------------------
  GLSL for the 3D avatar. Everything is procedural: no textures, no models.

  - shell:    the hood, cloak and helmet. Cheap hand-rolled lighting
              (one key light + fresnel rim in the theme colour) plus a slow
              horizontal scanline sweeping across the fabric.
  - visor:    the glowing eye band. Two slanted eye slits, scanlines, blink
              and an occasional glitch that tears the rows sideways.
  - mouth:    the visor-mouth light bar. A row of segments whose heights
              follow the audio bands (a rough "viseme" look).
  - halo:     a dashed HUD ring behind the head.
  - points:   soft round particles.
*/

/* Shared vertex shader for meshes that need uv + view-space normal. */
export const surfaceVertex = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vWorld;

  void main() {
    vUv = uv;
    vec4 world = modelMatrix * vec4(position, 1.0);
    vec4 view = viewMatrix * world;
    vWorld = world.xyz;
    vView = -view.xyz;
    vNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * view;
  }
`;

export const shellFragment = /* glsl */ `
  uniform vec3 uBase;        // fabric / shell colour
  uniform vec3 uRim;         // theme glow colour
  uniform float uRimStrength;
  uniform float uRimPower;
  uniform float uSpec;       // 0 = matte cloth, 1 = glossy helmet
  uniform float uShininess;
  uniform float uScan;       // scanline sweep strength
  uniform float uTime;

  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vWorld;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(vView);

    // Inside of the hood: almost black so the visor floats in shadow.
    if (!gl_FrontFacing) {
      float depth = 0.12 + 0.1 * pow(1.0 - abs(dot(n, v)), 2.0);
      gl_FragColor = vec4(uBase * depth, 1.0);
      return;
    }

    vec3 L = normalize(vec3(-0.45, 0.65, 0.6));
    float diffuse = max(dot(n, L), 0.0);
    float fresnel = pow(1.0 - max(dot(n, v), 0.0), uRimPower);
    float spec = pow(max(dot(reflect(-L, n), v), 0.0), uShininess) * uSpec;

    vec3 color = uBase * (0.28 + 0.72 * diffuse);
    color += uRim * fresnel * uRimStrength;
    color += vec3(spec);

    // Slow scanline sweeping down the body + fine static lines.
    float sweep = smoothstep(0.035, 0.0, abs(fract(vWorld.y * 0.45 - uTime * 0.12) - 0.5));
    float fine = step(0.5, fract(vWorld.y * 70.0)) * 0.012;
    color += uRim * (sweep * 0.12 + fine) * uScan * (0.3 + fresnel);

    gl_FragColor = vec4(color, 1.0);
  }
`;

export const visorFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;  // overall brightness (state driven)
  uniform float uBlink;      // 1 = open, 0 = closed
  uniform float uGlitch;     // 0..1 tear amount
  uniform float uTime;
  uniform float uLook;       // -1..1 horizontal gaze shift

  varying vec2 vUv;

  // Signed distance to a rounded box.
  float sdBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  }

  float hash(float x) { return fract(sin(x * 91.3458) * 47453.5453); }

  void main() {
    vec2 uv = vUv;

    // Glitch: tear horizontal rows sideways for a few frames.
    float row = floor(uv.y * 14.0);
    uv.x += (hash(row + floor(uTime * 30.0)) - 0.5) * 0.08 * uGlitch;

    // Eye slits: slanted inward/downward for a focused, non-cute look.
    vec2 p = vec2((uv.x - 0.5) * 3.2, (uv.y - 0.5));
    float side = sign(p.x);
    vec2 e = vec2(abs(p.x) - 0.42 - uLook * 0.04 * side, p.y);
    e.y += e.x * 0.32;                       // slant
    float eye = sdBox(e, vec2(0.25, 0.17 * uBlink + 0.012), 0.06);
    float core = smoothstep(0.02, -0.02, eye);
    float bloom = exp(-max(eye, 0.0) * 18.0) * 0.55;

    // Visor glass: faint tint, scanlines and a soft edge fade.
    float scan = 0.65 + 0.35 * step(0.5, fract(uv.y * 22.0 - uTime * 0.6));
    float edge = smoothstep(0.0, 0.08, uv.y) * smoothstep(1.0, 0.92, uv.y);
    float sideFade = smoothstep(0.0, 0.12, uv.x) * smoothstep(1.0, 0.88, uv.x);
    float glass = 0.16 * edge * sideFade;
    // Thin frame lines on the top and bottom edge of the visor band.
    float frame = (smoothstep(0.1, 0.0, abs(uv.y - 0.06)) + smoothstep(0.1, 0.0, abs(uv.y - 0.94))) * 0.55 * sideFade;

    float light = (core * scan + bloom) * uIntensity;
    vec3 color = uColor * (light + glass + frame * uIntensity);
    color += vec3(1.0) * core * 0.35 * uIntensity;   // hot white centre
    float alpha = clamp(light + glass * 3.0 + frame, 0.0, 1.0) * sideFade;
    gl_FragColor = vec4(color, alpha);
  }
`;

export const mouthFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uLevel;      // overall amplitude 0..1
  uniform vec3 uBands;       // low, mid, high
  uniform float uIntensity;
  uniform float uTime;

  varying vec2 vUv;

  void main() {
    const float SEGMENTS = 11.0;
    float seg = floor(vUv.x * SEGMENTS);
    float local = fract(vUv.x * SEGMENTS);
    float centre = abs(seg - (SEGMENTS - 1.0) * 0.5) / ((SEGMENTS - 1.0) * 0.5); // 0 centre, 1 edge

    // Low energy in the middle, highs at the edges: a cheap viseme feel.
    float band = mix(uBands.x, mix(uBands.y, uBands.z, smoothstep(0.4, 1.0, centre)), smoothstep(0.0, 0.6, centre));
    float height = 0.1 + (1.1 * band + 0.45 * uLevel) * (1.0 - centre * 0.45);
    height = clamp(height, 0.1, 1.0);

    float gap = step(0.18, local) * step(local, 0.82);
    float bar = step(abs(vUv.y - 0.5) * 2.0, height) * gap;
    float sideFade = smoothstep(0.0, 0.1, vUv.x) * smoothstep(1.0, 0.9, vUv.x);

    float glow = bar * (0.35 + 0.9 * uLevel + 0.15 * sin(uTime * 2.0)) * uIntensity * sideFade;
    vec3 color = uColor * glow + vec3(1.0) * bar * uLevel * 0.25;
    gl_FragColor = vec4(color, clamp(glow, 0.0, 1.0));
  }
`;

export const haloFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  uniform float uSpeed;
  uniform float uOpacity;

  varying vec2 vUv;

  void main() {
    // RingGeometry uv: map to an angle around the centre.
    vec2 p = vUv - 0.5;
    float angle = atan(p.y, p.x) / 6.28318 + 0.5;
    float dash = step(0.45, fract(angle * 36.0 + uTime * uSpeed));
    float arc = smoothstep(0.0, 0.08, fract(angle + uTime * uSpeed * 0.05)) * 0.6 + 0.4;
    gl_FragColor = vec4(uColor, dash * arc * uOpacity);
  }
`;

export const pointsVertex = /* glsl */ `
  uniform float uTime;
  uniform float uSize;
  uniform float uPixelRatio;
  attribute float aSeed;
  varying float vAlpha;

  void main() {
    vec3 p = position;
    // Rise slowly and wrap around, with a little sideways drift.
    p.y = mod(p.y + uTime * (0.05 + aSeed * 0.08) + 1.4, 2.8) - 1.4;
    p.x += sin(uTime * 0.5 + aSeed * 12.0) * 0.04;
    vec4 view = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * view;
    gl_PointSize = uSize * uPixelRatio * (0.6 + aSeed) / -view.z;
    // Fade near the top/bottom of the loop so wrapping is invisible.
    vAlpha = smoothstep(1.4, 0.9, abs(p.y)) * (0.35 + 0.65 * fract(aSeed * 7.0));
  }
`;

export const pointsFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vAlpha;

  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.0, d);
    gl_FragColor = vec4(uColor, a * vAlpha * uOpacity);
  }
`;

/* Plain uv-only vertex shader (halo, glows). */
export const uvVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/* Soft radial glow sprite. */
export const glowFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    vec2 p = (vUv - 0.5) * vec2(1.0, 2.6);
    float a = exp(-dot(p, p) * 9.0);
    gl_FragColor = vec4(uColor, a * uOpacity);
  }
`;
