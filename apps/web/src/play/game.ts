// Lanternfall village (Phaser 3, WebGL). Spec 9.1.
// The tile map is rendered ONCE into a 1-pixel-per-tile canvas texture and scaled up (nearest filtering);
// villagers are Blitter bobs. The heavy parts (flow fields, area generation, simulation) go through the router.
import Phaser from 'phaser';
import type { PathfindInput, PathfindOutput, SimtickInput, SimtickOutput } from '@sidekick/shared';
import { DIR_DX, DIR_DY, TILE, b64ToBytes, bytesToB64, mulberry32 } from '@sidekick/jobs';
import type { PlayParams } from '../env';
import { router } from '../sidekick/router';
import { recordFrame, store } from '../sidekick/store';
import { startListening, stopListening, warmOllama } from './dialogue';
import { GHOSTS, ghostBark, ghostSpeech, personaFor, talkToGhost, type GhostEvent } from './ghosts';

export const TILE_PX = 8;

// Four ghost personas (see ghosts.ts) + the frightened blue.
const GHOST_COLORS = [...GHOSTS.map((g) => g.color), 0x2121ff];
/** Within this many tiles a ghost can be talked to (Space / mic / typing). */
const TALK_RANGE = 8;
/** Within this many tiles a ghost may taunt on its own. */
const BARK_RANGE = 14;
/** A ghost's line is drawn above the ghost within this many tiles of the player, else above the player. */
const SPEECH_ANCHOR_RANGE = 10;

// Palette (RGB) for map tiles, index = TILE value.
const PALETTE: [number, number, number][] = [
  [58, 102, 52], // GRASS
  [38, 84, 140], // WATER
  [104, 104, 112], // ROCK
  [28, 64, 34], // TREE
  [160, 132, 92], // PATH
  [120, 96, 72], // FLOOR
  [66, 48, 40], // WALL
];

interface Village {
  W: number;
  H: number;
  tiles: Uint8Array;
  walkable: Uint8Array;
  targets: { id: string; x: number; y: number }[];
  gate: { x: number; y: number };
}

interface VillageSceneConfig {
  params: PlayParams;
}

function buildMaze(W: number, H: number, seed: number, nTargets: number): Village {
  const tiles = new Uint8Array(W * H);
  const walkable = new Uint8Array(W * H);
  const set = (x: number, y: number, t: number) => {
    if (x >= 0 && y >= 0 && x < W && y < H) tiles[y * W + x] = t;
  };

  // Initialize all to WALL
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      set(x, y, TILE.WALL);
    }

  // Recursive backtracker maze generation on cells 3 tiles apart
  const stack: [number, number][] = [];
  const step = 3; // 3 tiles between corridors (2 tiles wide with 1 tile wall between)
  
  // Make ONE rng at the top
  const rng = mulberry32(seed);

  // Start from a random position - use integer coords for cells
  let startX = Math.floor(rng() * W / step) * step + step;
  let startY = Math.floor(rng() * H / step) * step + step;
  
  set(startX, startY, TILE.PATH);
  stack.push([startX, startY]);

  while (stack.length > 0) {
    const [cx, cy] = stack[stack.length - 1];
    
    // Get unvisited neighbors at step distance - only up/down/left/right, no diagonals
    const neighbors: [number, number][] = [];
    const dirs: [number, number][] = [[step, 0], [-step, 0], [0, step], [0, -step]];
    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx >= 0 && nx < W - 1 && ny >= 0 && ny < H - 1 && tiles[ny * W + nx] === TILE.WALL) neighbors.push([nx, ny]);
    }

    if (neighbors.length > 0) {
      // Pick random neighbor
      const [nx, ny] = neighbors[Math.floor(rng() * neighbors.length)];
      // Carve 2x2 block in the gap between current and neighbor
      const midX = Math.floor((cx + nx) / 2);
      const midY = Math.floor((cy + ny) / 2);
      set(midX, midY, TILE.PATH);
      set(midX + 1, midY, TILE.PATH);
      set(midX, midY + 1, TILE.PATH);
      set(midX + 1, midY + 1, TILE.PATH);
      
      // Carve 2x2 block at the neighbor cell too
      set(nx, ny, TILE.PATH);
      set(nx + 1, ny, TILE.PATH);
      set(nx, ny + 1, TILE.PATH);
      set(nx + 1, ny + 1, TILE.PATH);
      
      stack.push([nx, ny]);
    } else {
      stack.pop();
    }
  }

  // Remove 15% of inner walls randomly to create loops
  const wallCount = W * H;
  const removeCount = Math.floor(wallCount * 0.15);
  for (let i = 0; i < removeCount; i++) {
    const rx = Math.floor(rng() * (W - 4)) + 2;
    const ry = Math.floor(rng() * (H - 4)) + 2;
    if (rx > 1 && rx < W - 2 && ry > 1 && ry < H - 2 && tiles[ry * W + rx] === TILE.WALL) {
      // Only open a wall if it has PATH on both sides (left+right or up+down)
      const left = tiles[(ry * W) + (rx - 1)];
      const right = tiles[(ry * W) + (rx + 1)];
      const up = tiles[((ry - 1) * W) + rx];
      const down = tiles[((ry + 1) * W) + rx];
      if ((left === TILE.PATH && right === TILE.PATH) || (up === TILE.PATH && down === TILE.PATH)) {
        set(rx, ry, TILE.PATH);
      }
    }
  }

  // Fill walkable after carving
  for (let i = 0; i < W * H; i++) {
    walkable[i] = tiles[i] === TILE.PATH ? 1 : 0;
  }

  // Create gate at any walkable tile (preferably near edge)
  let gateX = 0;
  let gateY = 0;
  for (let y = H - 1; y >= 0; y--) {
    for (let x = W - 1; x >= 0; x--) {
      if (tiles[y * W + x] === TILE.PATH) {
        gateX = x;
        gateY = y;
        break;
      }
    }
    if (gateX > 0) break;
  }

  // Create targets as random walkable tiles - use this.p.targets count
  const targets: Village['targets'] = [];
  for (let i = 0; i < nTargets; i++) {
    let tx = 0;
    let ty = 0;
    for (let tries = 0; tries < 100; tries++) {
      const rx = Math.floor(rng() * W);
      const ry = Math.floor(rng() * H);
      if (tiles[ry * W + rx] === TILE.PATH) {
        tx = rx;
        ty = ry;
        break;
      }
    }
    targets.push({ id: `chase${i}`, x: tx, y: ty });
  }

  return { W, H, tiles, walkable, targets, gate: { x: gateX, y: gateY } };
}

function paintTiles(W: number, H: number, tiles: ArrayLike<number>, seed: number, tint?: [number, number, number]) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(W, H);
  const d = img.data;
  const rng = mulberry32(seed);
  for (let i = 0; i < W * H; i++) {
    const c = PALETTE[tiles[i]] ?? PALETTE[0];
    const v = 0.9 + rng() * 0.2;
    const k = tint ?? [1, 1, 1];
    d[i * 4] = Math.min(255, c[0] * v * k[0]);
    d[i * 4 + 1] = Math.min(255, c[1] * v * k[1]);
    d[i * 4 + 2] = Math.min(255, c[2] * v * k[2]);
    d[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { canvas, ctx };
}

export class VillageScene extends Phaser.Scene {
  private p!: PlayParams;
  private v!: Village;
  private n = 0;
  private ax!: Float32Array;
  private ay!: Float32Array;
  private speed!: Float32Array;
  private tgt!: Uint8Array;
  private blitter!: Phaser.GameObjects.Blitter;
  private villageImage!: Phaser.GameObjects.Image;
  private fields: (Uint8Array | null)[] = [];
  private density!: Uint8Array;
  private walkableB64 = '';
  private gridSeq = 0;
  private recomputeAcc = 0;
  private simAcc = 0;
  private rng = mulberry32(42);
  private player!: Phaser.GameObjects.Arc;
  private px = 0;
  private py = 0;
  private keys!: Record<string, Phaser.Input.Keyboard.Key>;
  private lastFrame = 0;
  private bobs: Phaser.GameObjects.Bob[] = [];

  // Game fields
  private pellets!: Uint8Array;
  private pelletsLeft = 0;
  private mazeCtx!: CanvasRenderingContext2D;
  private mazeTex!: Phaser.Textures.CanvasTexture;
  private startX = 0;
  private startY = 0;
  private score = 0;
  private lives = 3;
  private frightenedMs = 0;
  private gameOver = false;
  private hud!: Phaser.GameObjects.Text;
  private banner!: Phaser.GameObjects.Text;
  private speech!: Phaser.GameObjects.Text;
  private nearestGhost = -1;
  private nearestDist = Infinity;
  private barkAcc = 0;

  constructor() {
    super('village');
  }

  init(data: { params: PlayParams }) {
    this.p = data.params;
  }

  create() {
    this.score = 0; this.lives = 3; this.frightenedMs = 0; this.gameOver = false; this.pelletsLeft = 0; this.bobs = [];
    if (this.textures.exists('village')) this.textures.remove('village');
    const { gridW: W, gridH: H } = this.p;
    const seed = (store.dispatch?.area?.seed ?? 42);
    this.v = buildMaze(W, H, seed, this.p.targets);
    this.walkableB64 = bytesToB64(this.v.walkable);
    this.density = new Uint8Array(W * H);
    this.fields = this.v.targets.map(() => null);
    void seed;

    const { canvas, ctx } = paintTiles(W, H, this.v.tiles, 7);
    this.mazeCtx = ctx;
    this.mazeTex = this.textures.addCanvas('village', canvas)!;

    // Build pellets
    this.pellets = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (this.v.walkable[y * W + x] === 1 && x % 3 === 0 && y % 3 === 0) {
          this.mazeCtx.fillStyle = '#ffffff';
          this.mazeCtx.fillRect(x, y, 1, 1);
          this.pellets[y * W + x] = 1;
        }
      }
    }
    // Find corner pellets (corners of walkable areas)
    const corners: [number, number][] = [[2, 2], [W - 3, 2], [2, H - 3], [W - 3, H - 3]];
    for (const [cx, cy] of corners) {
      let closestX = cx;
      let closestY = cy;
      let minDist = Infinity;
      for (let r = 0; r <= 10 && minDist > 0.5; r++) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            const x = cx + dx;
            const y = cy + dy;
            if (x >= 0 && x < W && y >= 0 && y < H && this.v.walkable[y * W + x] === 1) {
              const dist = Math.sqrt(dx * dx + dy * dy);
              if (dist < minDist) {
                minDist = dist;
                closestX = x;
                closestY = y;
              }
            }
          }
        }
      }
      this.pellets[closestY * W + closestX] = 2;
      this.mazeCtx.fillStyle = '#ff66ff'; this.mazeCtx.fillRect(closestX - 1, closestY - 1, 3, 3);
    }
    // Count pellets
    for (let i = 0; i < this.pellets.length; i++) {
      if (this.pellets[i]) this.pelletsLeft++;
    }
    this.mazeTex.refresh();

    this.villageImage = this.add.image(0, 0, 'village').setOrigin(0).setScale(TILE_PX);

    // Player (Pac-Man) - start on PATH tile closest to middle of map
    const hub = this.findClosestPathTile(W / 2, H / 2);
    this.px = hub.x + 0.5;
    this.py = hub.y + 0.5;
    this.startX = this.px;
    this.startY = this.py;
    this.player = this.add.circle(0, 0, 5, 0xffe600).setDepth(4);

    if (this.textures.exists('dots')) this.textures.remove('dots');
    const dots = this.textures.createCanvas('dots', GHOST_COLORS.length * 6, 6)!;
    const dctx = dots.getContext();
    GHOST_COLORS.forEach((c, i) => {
      dctx.fillStyle = `#${c.toString(16).padStart(6, '0')}`;
      dctx.fillRect(i * 6, 0, 5, 5);
      dots.add(i, 0, i * 6, 0, 5, 5);
    });
    dots.refresh();
    this.blitter = this.add.blitter(0, 0, 'dots').setDepth(2);
    this.spawnGhosts();

    this.cameras.main.setZoom(1.5);
    this.cameras.main.startFollow(this.player, true, 0.2, 0.2);
    this.setWorldBounds(this.v.W, this.v.H);
    this.cameras.main.setBackgroundColor('#0b0d12');

    // Input: keys are NOT captured so text inputs in the React shell keep working.
    const kb = this.input.keyboard!;
    const k = (c: number) => kb.addKey(c, false);
    const KC = Phaser.Input.Keyboard.KeyCodes;
    this.keys = {
      W: k(KC.W), A: k(KC.A), S: k(KC.S), D: k(KC.D), UP: k(KC.UP), DOWN: k(KC.DOWN), LEFT: k(KC.LEFT), RIGHT: k(KC.RIGHT),
    };
    kb.on('keydown', (e: KeyboardEvent) => this.onKeyDown(e));
    kb.on('keyup', (e: KeyboardEvent) => this.onKeyUp(e));

    // First flow fields + simtick right away.
    this.recomputeAcc = this.p.recomputeMs;
    this.simAcc = 5000;
    this.lastFrame = performance.now();

    // HUD and banner
    const z = 1.5, cw = this.scale.width, ch = this.scale.height;
    this.hud = this.add.text(cw / 2, ch / 2 + (16 - ch / 2) / z, '', { fontFamily: 'monospace', fontSize: '14px', color: '#ffe600', backgroundColor: '#000000a0', padding: { x: 6, y: 3 } }).setOrigin(0.5, 0).setScrollFactor(0).setDepth(10);
    this.banner = this.add.text(this.scale.width * 0.35, this.scale.height / 2, '', { fontFamily: 'monospace', fontSize: '16px', color: '#ffe600', backgroundColor: '#000000c0', padding: { x: 16, y: 10 } }).setOrigin(0.5).setScrollFactor(0).setDepth(11).setVisible(false);

    // Ghost dialogue (local Ollama): speech label that follows the speaking ghost.
    this.speech = this.add.text(0, 0, '', { fontFamily: 'monospace', fontSize: '9px', color: '#ffffff', backgroundColor: '#000000d0', padding: { x: 4, y: 2 }, wordWrap: { width: 150 } }).setOrigin(0.5, 1).setDepth(9).setVisible(false);
    ghostSpeech.until = 0;
    store.nearNpc = null;
    this.barkAcc = 0;
    void warmOllama(this.p.model);
  }

  private spawnGhosts() {
    const n = Math.min(this.p.villagers, 150);
    this.n = n;
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.speed = new Float32Array(n);
    this.tgt = new Uint8Array(n);
    this.bobs = [];
    for (let i = 0; i < n; i++) {
      this.speed[i] = 4 + this.rng() * 2;
      this.tgt[i] = i % this.v.targets.length;
      this.bobs.push(this.blitter.create(0, 0, i % 4));
      this.placeGhostFar(i);
    }
  }

  private placeGhostFar(i: number) {
    let lastWalkableX = 0;
    let lastWalkableY = 0;
    for (let tries = 0; tries < 300; tries++) {
      const x = Math.floor(this.rng() * this.v.W);
      const y = Math.floor(this.rng() * this.v.H);
      if (this.v.walkable[y * this.v.W + x] === 1) {
        const dx = x - Math.floor(this.px);
        const dy = y - Math.floor(this.py);
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist >= 40) {
          this.ax[i] = x + 0.5;
          this.ay[i] = y + 0.5;
          return;
        }
      }
    }
    // If all tries fail, use last walkable tile found
    for (let y = 0; y < this.v.H; y++) {
      for (let x = 0; x < this.v.W; x++) {
        if (this.v.walkable[y * this.v.W + x] === 1) {
          lastWalkableX = x;
          lastWalkableY = y;
        }
      }
    }
    this.ax[i] = lastWalkableX + 0.5;
    this.ay[i] = lastWalkableY + 0.5;
  }

  private updateChaseTargets() {
    const W = this.v.W;
    const H = this.v.H;
    for (let k = 0; k < this.v.targets.length; k++) {
      let px = Math.floor(this.px);
      let py = Math.floor(this.py);
      if (k === 0) {
        // Target is player position
      } else {
        const dir = k % 4;
        const n = 4 * k;
        if (dir === 0) py -= n; // up
        else if (dir === 1) px += n; // right
        else if (dir === 2) py += n; // down
        else if (dir === 3) px -= n; // left
      }
      px = Math.max(0, Math.min(W - 1, px));
      py = Math.max(0, Math.min(H - 1, py));
      let found = false;
      for (let r = 0; r <= 6 && !found; r++) {
        for (let dy = -r; dy <= r && !found; dy++) {
          for (let dx = -r; dx <= r && !found; dx++) {
            const x = px + dx;
            const y = py + dy;
            if (x >= 0 && x < W && y >= 0 && y < H && this.v.walkable[y * W + x] === 1) {
              this.v.targets[k].x = x;
              this.v.targets[k].y = y;
              found = true;
            }
          }
        }
      }
      if (!found) {
        this.v.targets[k].x = px;
        this.v.targets[k].y = py;
      }
    }
  }

  private findClosestPathTile(cx: number, cy: number): { x: number; y: number } {
    const W = this.v.W;
    const H = this.v.H;
    for (let dy = -30; dy <= 30; dy++) {
      for (let dx = -30; dx <= 30; dx++) {
        const x = Math.floor(cx + dx);
        const y = Math.floor(cy + dy);
        if (x >= 0 && x < W && y >= 0 && y < H && this.v.tiles[y * W + x] === TILE.PATH) {
          return { x, y };
        }
      }
    }
    // Fallback: find any PATH tile with smallest distance
    let bestX = Math.floor(W / 2);
    let bestY = Math.floor(H / 2);
    let minDist = Infinity;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (this.v.tiles[y * W + x] === TILE.PATH) {
          const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
          if (dist < minDist) {
            minDist = dist;
            bestX = x;
            bestY = y;
          }
        }
      }
    }
    return { x: bestX, y: bestY };
  }

  private setWorldBounds(W: number, H: number) {
    this.cameras.main.setBounds(0, 0, W * TILE_PX, H * TILE_PX);
  }

  private isTyping() {
    const a = document.activeElement;
    return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
  }

  private onKeyDown(e: KeyboardEvent) {
    if (this.isTyping()) return;
    switch (e.code) {
      case 'KeyL':
        store.forceLocal = !store.forceLocal;
        break;
      case 'KeyP':
        store.panelVisible = !store.panelVisible;
        break;
      case 'Enter':
        if (this.gameOver) this.scene.restart({ params: this.p });
        break;
      case 'Space':
        if (!e.repeat) micDown();
        break;
    }
  }

  private onKeyUp(e: KeyboardEvent) {
    if (e.code === 'Space' && store.listening) micUp(this.p.model);
  }

  // ---------------- Ghost dialogue ----------------
  private bark(i: number, event: GhostEvent) {
    if (i >= 0) ghostBark(i, event, this.p.model);
  }

  private findNearestGhost() {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.n; i++) {
      const dx = this.ax[i] - this.px;
      const dy = this.ay[i] - this.py;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    this.nearestGhost = best;
    this.nearestDist = Math.sqrt(bestD);
    if (best >= 0 && this.nearestDist <= TALK_RANGE) {
      const g = personaFor(best);
      if (store.nearNpc?.ghost !== best) store.nearNpc = { id: g.id, name: `${g.name} the ghost`, ghost: best };
    } else if (store.nearNpc) {
      store.nearNpc = null;
    }
  }

  private updateSpeech() {
    const now = performance.now();
    const i = ghostSpeech.ghost;
    if (ghostSpeech.until < now || i < 0 || i >= this.n || !ghostSpeech.text) {
      this.speech.setVisible(false);
      return;
    }
    const color = `#${ghostSpeech.color.toString(16).padStart(6, '0')}`;
    this.speech.setText(`${ghostSpeech.name}: ${ghostSpeech.text}`).setColor(color).setVisible(true);
    // Above the ghost when it's close (so certainly on camera); otherwise above the player, since the screen
    // edges are covered by the HUD, QR box and load panel (e.g. a ghost that just respawned far away).
    const dx = this.ax[i] - this.px;
    const dy = this.ay[i] - this.py;
    const close = dx * dx + dy * dy <= SPEECH_ANCHOR_RANGE * SPEECH_ANCHOR_RANGE;
    const [wx, wy] = close ? [this.ax[i], this.ay[i]] : [this.px, this.py];
    this.speech.setPosition(wx * TILE_PX, wy * TILE_PX - 6);
  }

  // ---------------- Crowd: density + flow fields ----------------
  private requestFlowFields() {
    const { W, H, targets } = this.v;
    const den = this.density;
    den.fill(0);
    for (let i = 0; i < this.n; i++) {
      const c = (this.ay[i] | 0) * W + (this.ax[i] | 0);
      const d = den[c] + 24;
      den[c] = d > 255 ? 255 : d;
    }
    const input: PathfindInput = {
      gridId: `village-${++this.gridSeq}`,
      width: W,
      height: H,
      walkableB64: this.walkableB64,
      densityB64: bytesToB64(den),
      targets,
    };
    if (router.canRemote('pathfind')) {
      router.pathfindInFlight = true;
      router
        .submitRemote('pathfind', input)
        .then((r) => this.applyFields(r.output as PathfindOutput))
        .catch(() => this.applyFields(router.runLocal<PathfindOutput>('pathfind', input).output))
        .finally(() => (router.pathfindInFlight = false));
    } else {
      this.applyFields(router.runLocal<PathfindOutput>('pathfind', input).output);
    }
  }

  private applyFields(out: PathfindOutput | undefined) {
    if (!out?.fields) return;
    for (const f of out.fields) {
      const idx = this.v.targets.findIndex((t) => t.id === f.targetId);
      if (idx >= 0) this.fields[idx] = b64ToBytes(f.dirsB64);
    }
  }

  private steerAgents(dt: number) {
    // Pac-Man only - no crowd steering needed yet
    const { W, walkable } = this.v;
    const ax = this.ax;
    const ay = this.ay;
    for (let i = 0; i < this.n; i++) {
      const ti = this.tgt[i];
      const f = this.fields[ti];
      let x = ax[i];
      let y = ay[i];
      if (f) {
        const dir = f[(y | 0) * W + (x | 0)];
        if (dir) {
          let vx = DIR_DX[dir];
          let vy = DIR_DY[dir];
          if (this.frightenedMs > 0) { vx = -vx; vy = -vy; }
          if (vx && vy) {
            vx *= 0.7071;
            vy *= 0.7071;
          }
          const s = this.speed[i] * dt;
          const nx = x + vx * s;
          const ny = y + vy * s;
          if (walkable[(ny | 0) * W + (nx | 0)]) {
            x = nx;
            y = ny;
          } else if (walkable[(y | 0) * W + (nx | 0)]) x = nx;
          else if (walkable[(ny | 0) * W + (x | 0)]) y = ny;
          // keep agents inside their cell lane when steering diagonally around corners
          ax[i] = x;
          ay[i] = y;
        }
      }
    }
    // Move bobs (n is 0 for now so nothing spawns yet)
    for (let i = 0; i < this.n; i++) {
      const bob = this.bobs[i];
      if (bob) {
        bob.x = ax[i] * TILE_PX - 2.5;
        bob.y = ay[i] * TILE_PX - 2.5;
        bob.setFrame(this.frightenedMs > 0 ? 4 : i % 4);
      }
    }
  }

  private checkCollisions() {
    for (let i = 0; i < this.n; i++) {
      const dx = this.ax[i] - this.px;
      const dy = this.ay[i] - this.py;
      if (dx * dx + dy * dy < 0.64) {
        if (this.frightenedMs > 0) {
          this.score += 200;
          this.bark(i, 'eaten');
          this.placeGhostFar(i);
        } else {
          this.lives--;
          this.bark(i, this.lives <= 0 ? 'gameover' : 'caught');
          this.px = this.startX;
          this.py = this.startY;
          for (let j = 0; j < this.n; j++) {
            this.placeGhostFar(j);
          }
          if (this.lives <= 0) this.endGame('GAME OVER - press Enter');
        }
        return;
      }
    }
  }

  private endGame(msg: string) {
    this.gameOver = true;
    this.banner.setText(msg).setVisible(true);
  }

  // ---------------- Simulation ----------------
  private requestSim() {
    const d = store.dispatch ?? ({} as any);
    const input: SimtickInput = { seed: d.area?.seed ?? 42, tick: ++store.simTick, npcCount: this.n, areaIds: ['village', 'beyond-gate'] };
    router
      .run<SimtickOutput>('simtick', input)
      .then((r) => (store.sim = r.output))
      .catch(() => undefined);
  }

  // ---------------- Frame ----------------
  update() {
    const now = performance.now();
    const frameMs = now - this.lastFrame;
    this.lastFrame = now;
    recordFrame(frameMs);
    const dt = Math.min(frameMs, 100) / 1000;

    this.updateSpeech();
    if (this.gameOver) return;
    // Time stops while the player is talking to a ghost (typing or holding the mic).
    if (this.isTyping() || store.listening) return;
    if (this.frightenedMs > 0) this.frightenedMs -= frameMs;

    // Player movement (Pac-Man)
    if (!this.isTyping()) {
      const k = this.keys;
      let mx = (k.D.isDown || k.RIGHT.isDown ? 1 : 0) - (k.A.isDown || k.LEFT.isDown ? 1 : 0);
      let my = (k.S.isDown || k.DOWN.isDown ? 1 : 0) - (k.W.isDown || k.UP.isDown ? 1 : 0);
      if (mx && my) {
        mx *= 0.7071;
        my *= 0.7071;
      }
      const W = this.v.W;
      const H = this.v.H;
      const walk = this.v.walkable;
      const sp = 7 * dt; // Pac-Man speed: 7 tiles/sec
      const nx = Math.max(0, Math.min(W - 0.01, this.px + mx * sp));
      const ny = Math.max(0, Math.min(H - 0.01, this.py + my * sp));
      if (walk[(this.py | 0) * W + (nx | 0)]) this.px = nx;
      if (walk[(ny | 0) * W + (this.px | 0)]) this.py = ny;
    }
    this.player.setPosition(this.px * TILE_PX, this.py * TILE_PX);

    // Eating pellets
    const pi = (this.py | 0) * this.v.W + (this.px | 0);
    if (this.pellets[pi]) {
      const big = this.pellets[pi] === 2;
      this.pellets[pi] = 0;
      this.pelletsLeft--;
      this.mazeCtx.fillStyle = 'rgb(160,132,92)';
      this.mazeCtx.fillRect(this.px | 0, this.py | 0, 1, 1);
      this.mazeTex.refresh();
      this.score += big ? 50 : 10;
      if (big) {
        this.frightenedMs = 8000;
        this.bark(this.nearestGhost, 'frightened');
      }
      if (this.pelletsLeft <= 0) {
        this.bark(this.nearestGhost, 'win');
        this.endGame('YOU WIN - press Enter');
      }
    }

    // Crowd: recompute fields every recomputeMs (skip while a remote pathfind is outstanding).
    this.updateChaseTargets();
    this.recomputeAcc += frameMs;
    if (this.recomputeAcc >= this.p.recomputeMs) {
      if (!router.pathfindInFlight) {
        this.recomputeAcc = 0;
        this.requestFlowFields();
      }
    }
    this.steerAgents(dt);

    // Check collisions
    this.checkCollisions();

    // Ghost dialogue: who is close enough to talk to, and occasional taunts from a nearby ghost.
    this.findNearestGhost();
    this.barkAcc += frameMs;
    if (this.barkAcc >= 2000) {
      this.barkAcc = 0;
      if (this.nearestDist <= BARK_RANGE && this.frightenedMs <= 0) this.bark(this.nearestGhost, 'near');
    }

    this.simAcc += frameMs;
    if (this.simAcc >= 5000) {
      this.simAcc = 0;
      this.requestSim();
    }

    // Update HUD
    this.hud.setText(`SCORE ${this.score}   LIVES ${this.lives}`);
    if (this.gameOver) return;
  }
}

export function createGame(parent: HTMLElement, params: PlayParams): Phaser.Game {
  const game = new Phaser.Game({
    type: Phaser.WEBGL,
    parent,
    backgroundColor: '#0b0d12',
    pixelArt: true,
    scale: { mode: Phaser.Scale.RESIZE, width: parent.clientWidth || window.innerWidth, height: parent.clientHeight || window.innerHeight },
    fps: { smoothStep: false },
    banner: false,
  });
  game.scene.add('village', VillageScene, true, { params });
  return game;
}

/** Mic button in the React shell (and Space): talk to the nearest ghost. */
export function micDown() {
  if (store.nearNpc?.ghost != null) void startListening();
}

export async function micUp(model: string) {
  const ghost = store.nearNpc?.ghost;
  const text = await stopListening();
  if (ghost != null && text) await talkToGhost(ghost, text, model);
}
