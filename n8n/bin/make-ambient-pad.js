#!/usr/bin/env node
// Generates the built-in background music for manga-render.js: a soft ambient pad that
// loops seamlessly every 64 s (Am - F - C - G, 16 s per chord, slow crossfades, reverb).
//   node make-ambient-pad.js <out.m4a>
'use strict';
const { execFileSync } = require('child_process');
const FF = process.env.FFMPEG || '/home/node/.n8n/bin/ffmpeg';
const out = process.argv[2];
const P = 64; // loop length (s); every frequency is a multiple of 1/64 Hz so the loop is seamless
const L = 16; // seconds per chord
const X = 4; // crossfade (s)
const q = (f) => Math.round(f * P) / P;
const chords = [
  [110.0, 164.81, 220.0, 261.63], // A minor
  [87.31, 130.81, 174.61, 220.0], // F major
  [130.81, 196.0, 261.63, 329.63], // C major
  [98.0, 146.83, 196.0, 246.94], // G major
];
const channel = (detune) =>
  chords
    .map((notes, k) => {
      const d = `mod(t-${k * L}+${X / 2},${P})`;
      const w = `if(lt(${d},${X}),0.5-0.5*cos(PI*${d}/${X}),if(lt(${d},${L}),1,if(lt(${d},${L + X}),0.5+0.5*cos(PI*(${d}-${L})/${X}),0)))`;
      const [bass, ...rest] = notes.map((f) => q(f * detune));
      const tones = [
        `0.45*sin(2*PI*${bass}*t)`,
        `0.06*sin(2*PI*${q(bass * 2)}*t)`,
        ...rest.map((f) => `0.2*sin(2*PI*${f}*t)`),
      ].join('+');
      return `(${w})*(${tones})`;
    })
    .join('+');
const expr = `${channel(1)}|${channel(1.004)}`;
// Render three periods with all effects, keep the middle one (reverb tails wrap correctly).
execFileSync(FF, [
  '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', `aevalsrc=exprs='${expr}':s=44100:d=${P * 3}`,
  '-af', [
    'tremolo=f=0.125:d=0.18',
    'lowpass=f=1800',
    'highpass=f=45',
    'aecho=0.8:0.55:120|260|430:0.3|0.22|0.15',
    `atrim=start=${P}:end=${P * 2}`,
    'asetpts=PTS-STARTPTS',
    'volume=-6dB',
  ].join(','),
  '-c:a', 'aac', '-b:a', '160k', out,
]);
console.log(`wrote ${out}`);
