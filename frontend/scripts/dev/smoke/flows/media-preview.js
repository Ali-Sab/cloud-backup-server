'use strict';

// The desktop preview plays videos and the motion of a Live Photo, from the
// local folder and from a temporary copy of a cloud-only file.
// The clips are H.264 that Chromium records on this machine. This flow does not
// prove that an iPhone (HEVC) clip plays.

const fs = require('fs');
const path = require('path');
const sha256 = require('../../sha256');

const VIDEO_ERROR = 'This video could not be played here.';
const HEIC_NOTE = 'This app cannot show HEIC photos.';
// Larger than the 50 MiB limit of the other local previews.
const PADDING_BYTES = 60 * 1024 * 1024;

const VIDEO = 'VID_0001.MP4';
const STILL_CLIP = 'Live/IMG_0001.JPG.MOV';

const js = (value) => JSON.stringify(value);

const MODAL = "document.getElementById('preview-modal')";
const PLAYER = "document.querySelector('#preview-modal video.preview-video')";
const MOTION = "document.querySelector('#preview-modal video.preview-live-video')";
const BUTTON = "document.querySelector('#preview-modal .preview-motion-btn')";
const STILL = "document.querySelector('#preview-modal img.preview-image')";

/** A short H.264 MP4 and a JPG that this Chromium makes, so that the repo holds no binary fixture. */
const MAKE_MEDIA = `(async () => {
  const base64 = (bytes) => {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text);
  };
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 240;
  const context = canvas.getContext('2d');
  const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/mp4;codecs=avc1.42E01E' });
  const parts = [];
  recorder.ondataavailable = (e) => parts.push(e.data);
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start();
  for (let i = 0; i < 90; i += 1) {
    context.fillStyle = 'rgb(' + (i * 2) + ', 90, 90)';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await new Promise((resolve) => setTimeout(resolve, 33));
  }
  recorder.stop();
  await stopped;
  const mp4 = base64(new Uint8Array(await new Blob(parts).arrayBuffer()));
  const still = document.createElement('canvas');
  still.width = 640;
  still.height = 480;
  const paint = still.getContext('2d');
  paint.fillStyle = 'rgb(180, 120, 60)';
  paint.fillRect(0, 0, still.width, still.height);
  return { mp4, jpg: still.toDataURL('image/jpeg').split(',')[1] };
})()`;

/**
 * The clip with a large `free` box between `moov` and the first `moof`: the
 * player must ask for a later byte range to reach the first frame.
 */
function padded(t, clip) {
  const boxes = [];
  for (let at = 0; at + 8 <= clip.length;) {
    const size = clip.readUInt32BE(at);
    if (size < 8) break;
    boxes.push({ type: clip.toString('latin1', at + 4, at + 8), at });
    at += size;
  }
  const moov = boxes.find((box) => box.type === 'moov');
  const moof = boxes.find((box) => box.type === 'moof');
  if (!moov || !moof || moov.at > moof.at) {
    t.fail('the recorded clip is not moov then moof: ' + js(boxes.map((box) => box.type)));
  }
  const free = Buffer.alloc(PADDING_BYTES);
  free.writeUInt32BE(PADDING_BYTES, 0);
  free.write('free', 4, 'latin1');
  return Buffer.concat([clip.subarray(0, moof.at), free, clip.subarray(moof.at)]);
}

const mediaTmp = (t) => path.join(t.root, 'userdata', 'media-tmp');

/** The names in media-tmp; none when it does not exist. */
function copies(t) {
  try {
    return fs.readdirSync(mediaTmp(t));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function preview(t, name) {
  await t.clickInRow(t.rowJs(name), name, 'row', '.file-name');
  await t.wait(MODAL);
}

async function close(t) {
  await t.click('#preview-modal .modal-close');
  await t.wait(`!${MODAL}`);
}

const modalText = (t) => t.eval(`(${MODAL} || {}).textContent || ''`);

/** Waits for `ready`; a preview that shows an error or a note instead fails with its text. */
async function waitMedia(t, ready, what) {
  const failed = `!!document.querySelector('#preview-modal .preview-error')
    || (${MODAL} && ${MODAL}.textContent.includes('could not be played'))`;
  try {
    await t.wait(`(${ready}) || (${failed})`, 20000);
  } catch (err) {
    t.fail(what + ' did not become ready: ' + js(await modalText(t)));
  }
  if (!await t.eval(`!!(${ready})`)) t.fail(what + ' failed: ' + js(await modalText(t)));
}

const playerReady = `${PLAYER} && ${PLAYER}.videoWidth === 320`;
const motionReady = `document.querySelector('#preview-modal .preview-stage.ready') && ${BUTTON}`;

async function playVideo(t) {
  await waitMedia(t, playerReady, 'the video');
  const state = await t.eval(`(() => {
    const v = ${PLAYER};
    return { controls: v.controls, paused: v.paused, src: v.getAttribute('src') };
  })()`);
  if (!state.controls) t.fail('the video has no controls');
  if (!state.paused) t.fail('the video started by itself');
  if (!String(state.src).startsWith('cbmedia://')) t.fail('the video source is ' + js(state.src));
  await t.eval(`${PLAYER}.play().then(() => true)`);
  await t.wait(`${PLAYER} && ${PLAYER}.currentTime > 0.2`, 20000);
}

/** Presses the motion button, sees the clip play, and stops it. */
async function playMotion(t, what) {
  const state = await t.eval(`[${MOTION}.muted, ${MOTION}.paused, ${BUTTON}.textContent, ${MOTION}.getAttribute('src')]`);
  if (!state[0]) t.fail(what + ': the motion is not muted');
  if (!state[1]) t.fail(what + ': the motion started by itself');
  if (state[2] !== 'Play motion') t.fail(what + ': the button reads ' + js(state[2]));
  if (!String(state[3]).startsWith('cbmedia://')) t.fail(what + ': the motion source is ' + js(state[3]));
  await t.click('#preview-modal .preview-motion-btn');
  await t.wait(`document.querySelector('#preview-modal .preview-stage.playing')
    && ${BUTTON}.textContent === 'Stop' && ${MOTION}.currentTime > 0`);
  const opacity = await t.eval(`getComputedStyle(${MOTION}).opacity`);
  if (opacity !== '1') t.fail(what + ': the playing motion has opacity ' + opacity);
}

async function stopMotion(t) {
  await t.click('#preview-modal .preview-motion-btn');
  await t.wait(`${BUTTON}.textContent === 'Play motion' && ${MOTION}.paused`);
}

async function openButtonText(t) {
  return t.eval("(document.querySelector('#preview-modal .preview-open-btn') || {}).textContent || null");
}

async function serverSha(t, folderId, name) {
  const res = await t.fileResponse(folderId, name);
  if (res.status !== 200) t.fail('GET ' + name + ' answered ' + res.status);
  const current = res.body && res.body.file && res.body.file.current;
  if (!current) t.fail(name + ' has no current version on the server');
  return current.sha256;
}

/** The one temporary copy must hold the bytes of the server version. */
async function expectOneCopy(t, expectedSha, what) {
  const names = copies(t);
  if (names.length !== 1 || !names[0].startsWith('m-')) {
    t.fail(what + ': media-tmp holds ' + js(names) + ', expected one m-* folder');
  }
  const inside = fs.readdirSync(path.join(mediaTmp(t), names[0]));
  if (js(inside) !== js(['clip'])) t.fail(what + ': the copy folder holds ' + js(inside));
  const actual = sha256(fs.readFileSync(path.join(mediaTmp(t), names[0], 'clip')));
  if (actual !== expectedSha) t.fail(what + ': the copy sha is ' + actual + ', expected ' + expectedSha);
}

async function closeAndExpectNoCopy(t) {
  await close(t);
  await t.waitFor(() => copies(t).length === 0, 'media-tmp to be empty after close');
}

module.exports = {
  name: 'media-preview',
  timeoutMs: 120000,

  async run(t) {
    await t.wait("document.querySelector('.folder-card')");
    const folderId = await t.folderId();

    const made = await t.eval(MAKE_MEDIA);
    const mp4 = Buffer.from(made.mp4, 'base64');
    const jpg = Buffer.from(made.jpg, 'base64');
    const mov = Buffer.from(mp4);
    mov.write('qt  ', 8, 'latin1');
    const heic = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heicnot a real picture', 'latin1');
    const broken = Buffer.from('\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  not a real video', 'latin1');
    const video = padded(t, mp4);

    t.writeLocal('IMG_0001.JPG', jpg);
    t.writeLocal(STILL_CLIP, mov);
    t.writeLocal('IMG_0002.HEIC', heic);
    t.writeLocal('Live/IMG_0002.MOV', mov);
    t.writeLocal('IMG_0003.JPG', jpg);
    t.writeLocal(VIDEO, video);
    t.writeLocal('VID_0002.MOV', broken);

    await t.openFolderCard(folderId);
    const names = ['IMG_0001.JPG', 'IMG_0002.HEIC', 'IMG_0003.JPG', VIDEO, 'VID_0002.MOV'];
    for (const name of names) await t.waitRow(name);

    // A local video over 50 MiB.
    await preview(t, VIDEO);
    await playVideo(t);
    await t.eval(`${PLAYER}.pause(); true`);
    // A recorded clip does not always have a duration or a seek range.
    if (await t.eval(`isFinite(${PLAYER}.duration) && ${PLAYER}.seekable.length > 0`)) {
      await t.eval(`${PLAYER}.currentTime = 1; true`);
      await t.wait(`!${PLAYER}.seeking && ${PLAYER}.currentTime >= 0.9`);
    }
    if (await openButtonText(t) !== 'Open on this PC') t.fail('the local video has no Open on this PC button');
    if (copies(t).length !== 0) t.fail('a local video made a temporary copy: ' + js(copies(t)));
    await t.shot('video-local');
    await close(t);

    // A JPG Live Photo.
    await preview(t, 'IMG_0001.JPG');
    await waitMedia(t, `${STILL} && ${STILL}.naturalWidth === 640`, 'the still');
    await waitMedia(t, motionReady, 'the motion of IMG_0001.JPG');
    await playMotion(t, 'IMG_0001.JPG');
    const stillShown = await t.eval(`getComputedStyle(${STILL}).visibility`);
    if (stillShown !== 'hidden') t.fail('the still covers the playing motion: ' + stillShown);
    await stopMotion(t);
    await t.shot('live-jpg');
    await close(t);

    // A HEIC Live Photo: only the motion can show.
    await preview(t, 'IMG_0002.HEIC');
    await waitMedia(t, `document.querySelector('#preview-modal .preview-stage.clip-only.ready') && ${BUTTON}`,
      'the motion of IMG_0002.HEIC');
    if (!(await modalText(t)).includes(HEIC_NOTE)) t.fail('no HEIC note: ' + js(await modalText(t)));
    const height = await t.eval(`${MOTION}.clientHeight`);
    if (!(height > 0)) t.fail('the HEIC motion has height ' + height);
    await playMotion(t, 'IMG_0002.HEIC');
    await t.shot('live-heic');
    await close(t);

    // A JPG with no clip.
    await preview(t, 'IMG_0003.JPG');
    await waitMedia(t, `${STILL} && ${STILL}.naturalWidth === 640`, 'the still with no clip');
    const extras = await t.eval("document.querySelectorAll('#preview-modal video, #preview-modal .preview-motion-btn').length");
    if (extras !== 0) t.fail('a JPG with no clip shows ' + extras + ' motion elements');
    await close(t);

    // A video that cannot play.
    await preview(t, 'VID_0002.MOV');
    await t.wait("document.querySelector('#preview-modal .preview-error')", 20000);
    const error = await t.eval("document.querySelector('#preview-modal .preview-error').textContent");
    if (error !== VIDEO_ERROR) t.fail('the broken video says ' + js(error));
    const videos = await t.eval("document.querySelectorAll('#preview-modal video').length");
    if (videos !== 0) t.fail('the broken video left ' + videos + ' video elements');
    if (await openButtonText(t) !== 'Open on this PC') t.fail('the broken video has no Open on this PC button');
    await t.shot('video-broken');
    await close(t);

    // Cloud only: the video, and the clip of a still that stays local.
    const backup = await t.eval(`window.electronAPI.backupFolder(${js(folderId)})`);
    if (!backup.ok || backup.data.state !== 'done') t.fail('backup failed: ' + js(backup));
    const moved = [[VIDEO, sha256(video)], [STILL_CLIP, sha256(mov)]];
    for (const [rel, sha] of moved) {
      const result = await t.eval(`window.electronAPI.moveToCloudOnly(${js(folderId)}, ${js(rel)})`);
      if (!result.ok || result.data.status !== 'moved') t.fail('move of ' + rel + ' failed: ' + js(result));
      if (t.localExists(rel)) t.fail(rel + ' is still on the PC');
      if (await serverSha(t, folderId, rel) !== sha) t.fail('the server does not hold the bytes of ' + rel);
    }

    await t.click('#all-folders-btn');
    await t.wait(t.cardJs(folderId));
    await t.openFolderCard(folderId);
    await t.waitRowClass(VIDEO, 'cloud-only', 20000);
    await t.waitRow('IMG_0001.JPG');

    await preview(t, VIDEO);
    await playVideo(t);
    await expectOneCopy(t, await serverSha(t, folderId, VIDEO), 'the cloud video');
    await t.shot('video-cloud');
    await closeAndExpectNoCopy(t);

    await preview(t, 'IMG_0001.JPG');
    await waitMedia(t, motionReady, 'the motion from the cloud');
    await playMotion(t, 'the cloud clip');
    await expectOneCopy(t, await serverSha(t, folderId, STILL_CLIP), 'the cloud clip');
    await closeAndExpectNoCopy(t);
  },
};
