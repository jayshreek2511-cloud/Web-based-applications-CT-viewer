import NiiVue, { OVERLAY_COLOR_BLEND, SHOW_RENDER, SLICE_TYPE } from '@niivue/niivue';
import { ORGANS, dataUrl } from './data-config.js';

const rgb = (hex) => hex.match(/\w\w/g).map((v) => parseInt(v, 16));
const hasGzipMagic = (bytes) => bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

/** Thin NiiVue adapter: UI never needs to know volume indices or WebGL details. */
export class CTViewer {
  constructor(canvasId, onLocation) {
    this.nv = new NiiVue({
      backgroundColor: [0.035, 0.055, 0.1, 1], crosshairColor: [0.2, 0.85, 1, 0.9],
      crosshairWidth: 2, crosshairGap: 0, isColorbarVisible: false, isOrientCubeVisible: true, volumeIsNearestInterpolation: true,
      // NiiVue draws this marker at crosshairPos in the volume render.
      is3DCrosshairVisible: true,
      sliceType: SLICE_TYPE.MULTIPLANAR, showRender: SHOW_RENDER.ALWAYS, placeholderText: '',
      // Default ADDITIVE blending tints voxels where masks overlap.
      volumeOverlayColorBlend: OVERLAY_COLOR_BLEND.OVER,
      // The UI's own drop handler loads files; NiiVue's would load them twice.
      isDragDropEnabled: false,
    });
    this.canvasId = canvasId;
    this.crosshairOn = true;
    this.cutAtCrosshair = false;
    this.nv.addEventListener('locationChange', ({ detail: location }) => {
      this.location = location;
      if (this.cutAtCrosshair) this.updateCrosshairClip();
      onLocation(location, this.maskHitsAtLocation(location));
    });
  }

  async init() {
    await this.nv.attachTo(this.canvasId);
    // NiiVue emits locationChange before this listener runs, so this
    // reports the exact voxels inspected after a 2D click.
    document.getElementById(this.canvasId).addEventListener('click', () => this.logCrosshairMaskHits());
  }

  maskHitsAtLocation(location) {
    return ORGANS.map((organ, index) => {
      const sample = location?.values[index + 1];
      return sample && { id: organ.id, name: organ.name, value: sample.value, vox: sample.vox };
    }).filter((mask) => mask && Number(mask.value) > 0.5);
  }

  logCrosshairMaskHits() {
    if (!this.location) return;
    const hits = this.maskHitsAtLocation(this.location);
    console.debug('BodyMaps click:', JSON.stringify({
      crosshairVox: this.location.vox,
      maskHits: hits.map(({ name, vox: maskVox, value }) => ({ name, vox: maskVox, value })),
    }));
  }

  async loadDefault(onProgress, maskCount = ORGANS.length) {
    const volumes = [
      // Keep the filename so NiiVue can select its NIfTI loader.
      { url: dataUrl('ct.nii.gz'), name: 'ct.nii.gz', colormap: 'gray', calMin: -160, calMax: 240 },
      ...ORGANS.slice(0, maskCount).map((organ) => ({ url: dataUrl(`segmentations/${organ.id}.nii.gz`), name: `${organ.id}.nii.gz`, opacity: organ.opacity, calMin: 0.5, calMax: 1 })),
    ];

    let completed = 0;
    const loaded = [];
    for (const volume of volumes) {
      const response = await fetch(volume.url);
      if (!response.ok) throw new Error(`Could not load ${volume.name} (${response.status})`);
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const magic = [...bytes.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
      const compressed = hasGzipMagic(bytes);
      console.info(`BodyMaps load: ${volume.name}; first bytes ${magic}; ${compressed ? 'gzip payload' : 'already decompressed'}`);
      // CDN hosts vary: a Content-Encoding response reaches Fetch already
      // decompressed, while a raw .nii.gz file keeps its gzip magic. NiiVue
      // uses the supplied extension to choose the matching decoder.
      const name = compressed ? volume.name : volume.name.replace(/\.gz$/i, '');
      loaded.push({ ...volume, url: new File([buffer], name), name });
      completed += 1;
      onProgress(completed, volumes.length, volume.name);
    }
    onProgress(completed, volumes.length, 'adding volumes');
    ORGANS.slice(0, maskCount).forEach((organ, index) => { loaded[index + 1].colormap = this.addMaskColormap(index, organ.color); });
    await this.nv.loadVolumes(loaded);
    // The initial NiiVue options already select the multiplanar layout.
    // Avoid redundantly setting sliceType here: it synchronously redraws while
    // the loading overlay is still visible and was the CT-only hang point.
  }

  addMaskColormap(index, color) {
    const [r, g, b] = rgb(color);
    return this.nv.addColormap(`bodymaps-${index}`, { R: [0, r], G: [0, g], B: [0, b], A: [0, 255], I: [0, 255] });
  }

  setMaskColor(index, color) {
    const colormap = this.addMaskColormap(index, color);
    if (this.nv.volumes[index + 1]) this.nv.setVolume(index + 1, { colormap });
  }
  setMaskVisible(index, visible) { this.setVolumeOpacity(index, visible ? Number(ORGANS[index].opacity) : 0); }
  setMaskOpacity(index, opacity) { ORGANS[index].opacity = Number(opacity); this.setVolumeOpacity(index, Number(opacity)); }
  setVolumeOpacity(index, opacity) { if (this.nv.volumes[index + 1]) this.nv.setVolume(index + 1, { opacity }); }
  setWindowLevel(window, level) {
    if (!this.nv.volumes[0]) return;
    this.nv.setVolume(0, { calMin: Number(level) - Number(window) / 2, calMax: Number(level) + Number(window) / 2 });
  }
  setView(view) {
    const types = { grid: SLICE_TYPE.MULTIPLANAR, axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL, render: SLICE_TYPE.RENDER };
    this.nv.sliceType = types[view];
  }
  updateCrosshairClip() {
    // setClipPlanes() takes [depth, azimuth, elevation]. An elevation of -90
    // gives an axial (Z) plane; depth is measured down from the volume centre.
    const z = this.nv.crosshairPos[2];
    this.nv.setClipPlanes([[0.5 - z, 0, -90]]);
  }
  setCutAtCrosshair(enabled) {
    this.cutAtCrosshair = enabled;
    if (enabled) this.updateCrosshairClip();
    // NiiVue documents depth > 2 as its no-clip sentinel, restoring the
    // untouched render whenever this control is switched off.
    else this.nv.setClipPlanes([[2, 0, 0]]);
    return this.cutAtCrosshair;
  }
  toggleCrosshair() { this.crosshairOn = !this.crosshairOn; this.nv.crosshairWidth = this.crosshairOn ? 2 : 0; return this.crosshairOn; }
  resetView() { this.nv.sliceType = SLICE_TYPE.MULTIPLANAR; }
  async loadFiles(files) {
    if (!files.length) return;
    await this.nv.loadVolumes([...files].map((file, i) => {
      const volume = { url: file, name: file.name, colormap: 'gray' };
      const index = (i - 1) % ORGANS.length;
      return i ? { ...volume, colormap: this.addMaskColormap(index, ORGANS[index].color), calMin: 0.5, calMax: 1 } : volume;
    }));
  }
}
