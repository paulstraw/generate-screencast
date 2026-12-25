#!/usr/bin/env node
/*
 * Synthesises each beat's voiceover with Phonon or edge-tts and records it in build.json.
 *
 *   node tts.mjs <dir>              // every beat status.mjs says needs a VO
 *   node tts.mjs <dir> save intro   // just these beats, stale or not
 *
 * The voice name picks the engine (isEdgeVoice in project.mjs). Both write a clip, vo/<id>.wav or .mp3, and vo/<id>.srt
 * with one cue per sentence, whose count must match the beat's `text`: captions take only the .srt's timing and the
 * text's words. The clip is then ffprobed and the `vo` entry recorded with the key it was made from, so status.mjs can
 * tell when `text`, `say` or the voice moves on. A `revo` flag on the beat is cleared.
 *
 * Phonon (Gradium's local English TTS, `uvx ptts`) reports no timing, so each sentence is synthesised on its own and
 * joined here, which makes the sentence times exact. Phonon itself speaks text in independent chunks of whole sentences
 * (up to 50 tokens), so this only makes its chunks smaller; PAUSE matches the pause it leaves inside a chunk. Every run
 * draws a new seed, so making a beat again gives a different take.
 *
 * edge-tts is a free online service that writes its own .srt.
 *
 * Every call has a timeout and is retried 3 times: edge-tts occasionally hangs, and Phonon's first run downloads the
 * package, model and voice (about 90 MB). Clips are written to temp files and renamed into place only once they pass,
 * so a failed beat keeps its old VO. One failing beat doesn't stop the others; the exit code is 1 if any failed.
 *
 *   import { synthesize } from './tts.mjs';
 *   synthesize(p, 'save', { run })   // run(cmd, args, timeout) → spawnSync-like result; tests stub it
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sentences, toSrt, ttsCues } from './captions.mjs';
import { isEdgeVoice } from './project.mjs';
import { voKey } from './timeline.mjs';

export const RETRIES = 3;
const EDGE_TIMEOUT = 30_000;
const PHONON_TIMEOUT = 300_000;

// Pinned: ptts releases often, and each version pins the model and voices it downloads.
const PTTS = 'ptts@0.10.1';
// Seconds between sentences, and what's kept of each clip around its speech so soft starts and ends aren't clipped.
const PAUSE = 0.5;
const PAD = 0.1;
// Phonon speaks 1–3 dB quieter than edge-tts. The limiter keeps peaks under -1.5 dBFS.
const LOUDER = 'volume=3dB,alimiter=limit=0.84:level=disabled';

const spawn = (cmd, args, timeout) => spawnSync(cmd, args, { encoding: 'utf8', timeout });

const probe = (file) =>
  Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));

// The edge-tts command line for a beat, writing to `media` and `subs`.
export const edgeArgs = (voice, beat, media, subs) => [
  'edge-tts',
  '--voice',
  voice,
  '--text',
  beat.say ?? beat.text,
  '--write-media',
  media,
  '--write-subtitles',
  subs,
];

// The Phonon command line for one sentence, writing a mono 16-bit WAV to `media`.
const phononArgs = (voice, sentence, seed, media) => [
  PTTS,
  '--lang',
  'en',
  '--quant',
  'q8',
  '--voice',
  voice,
  '--seed',
  String(seed),
  '--output',
  media,
  '--',
  sentence,
];

const RATE = 24_000; // what Phonon speaks at
const ffmpeg = (args, input) =>
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, maxBuffer: 2 ** 28, stdio: ['pipe', 'pipe', 'pipe'] });
const RAW = ['-f', 's16le', '-ac', '1', '-ar', String(RATE)];

// The samples [start, end] of a clip's speech: from its first to its last 10ms window above -40 dBFS, or null.
function speech(pcm) {
  const n = RATE / 100;
  let start = null;
  let end;
  for (let i = 0; i < pcm.length; i += n) {
    const win = pcm.subarray(i, i + n);
    if (Math.sqrt(win.reduce((sum, x) => sum + x * x, 0) / win.length) < 32768 * 0.01) continue;
    start ??= i;
    end = i + win.length;
  }
  return start === null ? null : [start, end];
}

// Joins one WAV per sentence into `media`, PAUSE apart, and writes the sentences' times to `subs`.
function join(clips, said, media, subs) {
  const parts = [];
  const cues = [];
  let at = 0;
  const push = (pcm) => (parts.push(pcm), (at += pcm.length));
  clips.forEach((file, i) => {
    const raw = ffmpeg(['-i', file, ...RAW, '-']);
    const pcm = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
    const [a, z] = speech(pcm) ?? [];
    if (a === undefined) throw new Error(`Phonon made no sound for ${JSON.stringify(said[i])}`);
    const from = Math.max(0, a - PAD * RATE);
    if (i) push(new Int16Array(Math.round((PAUSE - 2 * PAD) * RATE)));
    cues.push({ start: (at + a - from) / RATE, end: (at + z - from) / RATE, text: said[i] });
    push(pcm.subarray(from, z + PAD * RATE));
  });
  const all = Buffer.concat(parts.map((x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength)));
  ffmpeg([...RAW, '-i', '-', '-af', LOUDER, '-ar', String(RATE), media], all);
  fs.writeFileSync(subs, toSrt(cues));
}

// Makes one beat's VO and records it. Returns the `vo` entry; throws (leaving any previous VO in place) on failure.
export function synthesize(p, id, { run = spawn, retries = RETRIES, log = () => {} } = {}) {
  const beat = p.find(id);
  const voice = p.data.voice.tts;
  if (!voice) throw new Error('this project has a human voiceover; record it with record-vo.mjs');
  const media = p.voFile(id);
  const subs = p.subsFile(id);
  fs.mkdirSync(path.dirname(media), { recursive: true });
  const tmp = (file) => file.replace(/(\.[^./]+)$/, `.tmp$1`);
  const [tmpMedia, tmpSubs] = [tmp(media), tmp(subs)];
  const edge = isEdgeVoice(voice);
  const said = sentences(beat.say ?? beat.text);
  const clips = edge ? [] : said.map((_, i) => p.path(`vo/${id}.tmp${i + 1}.wav`));
  const clean = (files) => files.forEach((f) => fs.rmSync(f, { force: true }));

  // Runs `uvx <args>` until it has written `files`.
  const uvx = (engine, args, files, timeout) => {
    let error;
    for (let attempt = 0; attempt <= retries; attempt++) {
      clean(files);
      const r = run('uvx', args, timeout);
      error = r.error
        ? r.error.code === 'ETIMEDOUT'
          ? `timed out after ${timeout / 1000}s`
          : r.error.message
        : r.status !== 0
          ? (r.stderr || '').trim().split('\n').pop() || `exit ${r.status}`
          : files.every((f) => fs.existsSync(f) && fs.statSync(f).size)
            ? null
            : `${engine} wrote no audio or subtitles`;
      if (!error) return;
      if (attempt < retries) log(`  ${id}: ${error}; retrying (${attempt + 1}/${retries})`);
    }
    throw new Error(`${engine} failed for beat "${id}": ${error}`);
  };

  try {
    if (edge) uvx('edge-tts', edgeArgs(voice, beat, tmpMedia, tmpSubs), [tmpMedia, tmpSubs], EDGE_TIMEOUT);
    else {
      const seed = crypto.randomInt(2 ** 32);
      said.forEach((s, i) => uvx('Phonon', phononArgs(voice, s, seed, clips[i]), [clips[i]], PHONON_TIMEOUT));
      join(clips, said, tmpMedia, tmpSubs);
    }

    // Throws with both sentence lists when the .srt and the text split differently.
    ttsCues(tmpSubs, beat.text, `beat "${id}"`);
    const duration = Math.round(probe(tmpMedia) * 1000) / 1000;
    fs.renameSync(tmpMedia, media);
    fs.renameSync(tmpSubs, subs);
    const vo = { file: media, key: voKey(p.data, beat), duration, subs };
    p.recordBuild(id, { vo });
    p.clearFlags(id, ['revo']);
    return vo;
  } finally {
    clean([tmpMedia, tmpSubs, ...clips]);
  }
}

async function main(argv) {
  const [dir, ...ids] = argv;
  if (!dir || dir.startsWith('-') || ids.some((a) => a.startsWith('-'))) throw new Error('usage: node tts.mjs <dir> [ids…]');
  const { loadProject } = await import('./project.mjs');
  const p = loadProject(dir);
  if (!p.data.voice.tts) throw new Error('this project has a human voiceover; record it with record-vo.mjs');

  let todo = ids;
  if (!todo.length) {
    const { plan, gather } = await import('./status.mjs');
    todo = plan(p.data, p.build, await gather(p)).todo.vo;
    if (!todo.length) return console.log('every VO is up to date');
  }
  todo.forEach((id) => p.find(id));

  const failed = [];
  for (const id of todo) {
    try {
      const vo = synthesize(p, id, { log: console.log });
      console.log(`${id}: ${vo.duration.toFixed(3)}s  ${p.rel(vo.file)}`);
    } catch (err) {
      failed.push(id);
      console.error(`${id}: ${err.message}`);
    }
  }
  if (failed.length) {
    console.error(`\n${failed.length} beat(s) failed: ${failed.join(' ')}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(fs.realpathSync(process.argv[1])).href)
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
