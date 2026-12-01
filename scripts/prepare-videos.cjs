// Rebuild web playback files without changing the original portfolio videos.
// Run: node scripts/prepare-videos.cjs [--force]
// Requires FFmpeg on PATH, FFMPEG_PATH, or @ffmpeg-installer/ffmpeg.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const directory = path.join(root, 'assets', 'Motion Graphics');
let ffmpeg = process.env.FFMPEG_PATH;
if (!ffmpeg) {
  try { ffmpeg = require('@ffmpeg-installer/ffmpeg').path; }
  catch { ffmpeg = 'ffmpeg'; }
}
const variants = [
  { name: '480p', short: 480, long: 854, fps: 30, crf: 26, rate: '1000k', audio: '96k' },
  { name: '720p', short: 720, long: 1280, fps: 30, crf: 23, rate: '2200k', audio: '128k' },
  { name: 'preview', short: 360, long: 640, fps: 20, crf: 28, rate: '450k' }
];
const jobs = fs.readdirSync(directory).filter(name => /\.mp4$/i.test(name))
  .flatMap(name => variants.map(variant => ({ name, variant })));

async function encode({ name, variant }) {
  const output = path.join(directory, 'optimized', variant.name, name);
  if (fs.existsSync(output) && !process.argv.includes('--force')) return;
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = output.replace(/\.mp4$/i, '.temp.mp4');
  const scale = `scale='if(gte(iw,ih),min(${variant.long},iw),min(${variant.short},iw))':'if(gte(iw,ih),min(${variant.short},ih),min(${variant.long},ih))':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=${variant.fps}`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(directory, name)];
  if (variant.name === 'preview') args.push('-t', '8');
  args.push('-map', '0:v:0', '-vf', scale, '-c:v', 'libx264', '-preset', 'fast',
    '-threads', '2', '-crf', String(variant.crf), '-maxrate', variant.rate,
    '-bufsize', `${parseInt(variant.rate) * 2}k`, '-pix_fmt', 'yuv420p',
    '-g', String(variant.fps * 2), '-movflags', '+faststart');
  if (variant.audio) args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', variant.audio);
  else args.push('-an');
  args.push(temporary);
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';
    child.stderr.on('data', data => { error += data; });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${name}: ${error}`)));
  });
  fs.renameSync(temporary, output);
  console.log(`${variant.name}: ${name} (${(fs.statSync(output).size / 1048576).toFixed(2)} MB)`);
}

async function worker() {
  while (jobs.length) await encode(jobs.shift());
}
Promise.all([worker(), worker()]).catch(error => { console.error(error); process.exitCode = 1; });
