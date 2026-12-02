/*
  avatarShaders.js
  ---------------------------------------------------------------------------
  The few custom shaders the 3D avatar needs. Everything else (cloth, mask,
  laptop) uses three.js' standard PBR materials and real lights, so only the
  glowing parts are hand-written:

    visor      the chevron eye band: blink, look direction, scan sweep
    glow       soft radial "bloom" sprites (cheap fake bloom, no post-FX)
    points     rising data motes around the figure
*/

/* Plain uv-only vertex shader shared by the visor and glow sprites. */
export const uvVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/*
  Visor: drawn on a curved strip that hugs the mask. The band is a shallow
  chevron (outer ends higher) so the face reads as focused, not cute.
    uBlink  1 = open, 0 = closed (the band thins to a line)
    uLook   -1..1 moves the two bright "eyes" left/right
    uScan   0..1 strength of the sweeping scan light (working states)
*/
export const visorFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  uniform float uBlink;
  uniform float uLook;
  uniform float uScan;
  uniform float uGlitch;
  uniform float uTime;
  varying vec2 vUv;

  void main() {
    float x = vUv.x * 2.0 - 1.0;
    float y = vUv.y * 2.0 - 1.0;
    x += uGlitch * 0.04 * sin(y * 40.0 + uTime * 90.0);

    float centre = 0.42 * abs(x) - 0.16;
    float thick = mix(0.30, 0.10, abs(x)) * max(uBlink, 0.07);
    float d = abs(y - centre) - thick;
    float band = smoothstep(0.07, -0.03, d) * smoothstep(1.0, 0.86, abs(x));

    // Two hot spots where the eyes sit; uLook slides both together.
    float ex = 0.36;
    float lx = uLook * 0.12;
    float eyes = exp(-(pow(x - ex - lx, 2.0) * 34.0 + pow(y - centre, 2.0) * 16.0))
               + exp(-(pow(x + ex - lx, 2.0) * 34.0 + pow(y - centre, 2.0) * 16.0));

    // A light sweep crossing the visor while the assistant works.
    float sweep = exp(-pow((x - sin(uTime * 1.7) * 1.15) * 5.0, 2.0)) * uScan;

    float lines = 0.86 + 0.14 * sin(vUv.y * 140.0 + uTime * 3.0);
    vec3 col = uColor * band * (0.55 + 1.1 * eyes + 0.7 * sweep) * lines;
    col += vec3(1.0) * band * eyes * 0.45; // white-hot core
    gl_FragColor = vec4(col * uIntensity, band);
  }
`;

/* Soft radial sprite used as cheap bloom around the visor and laptop. */
export const glowFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float a = exp(-dot(p, p) * 3.2);
    gl_FragColor = vec4(uColor, a * uOpacity);
  }
`;

/* Data motes: rise slowly, wrap around, fade at the ends. */
export const pointsVertex = /* glsl */ `
  uniform float uTime;
  uniform float uSize;
  uniform float uPixelRatio;
  uniform float uSpeed;
  attribute float aSeed;
  varying float vAlpha;

  void main() {
    vec3 p = position;
    p.y = mod(p.y + uTime * (0.04 + aSeed * 0.07) * uSpeed + 1.4, 2.8) - 1.4;
    p.x += sin(uTime * 0.5 + aSeed * 12.0) * 0.04;
    vec4 view = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * view;
    gl_PointSize = uSize * uPixelRatio * (0.5 + aSeed) / -view.z;
    vAlpha = smoothstep(1.4, 0.8, abs(p.y)) * (0.3 + 0.7 * fract(aSeed * 7.0));
  }
`;

export const pointsFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    gl_FragColor = vec4(uColor, smoothstep(0.5, 0.0, d) * vAlpha * uOpacity);
  }
`;
