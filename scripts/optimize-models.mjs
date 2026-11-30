// Shrinks the glTF models in public/models for the web without a visible change: vertex data
// quantized (KHR_mesh_quantization) and meshopt-compressed (EXT_meshopt_compression), PNG textures
// re-encoded as lossless WebP (EXT_texture_webp). Cesium 1.147 decodes all three natively; the
// app's own CPU readers of the files (src/render/liveryGeom.js prepareModel: livery UV unwrap, rig)
// decode them first with liveryGeom.decodeGlb(). Uses only devDependencies already in package.json
// (@gltf-transform/*, meshoptimizer, sharp).
//
//   node scripts/optimize-models.mjs               optimise every model not optimised yet (in place)
//   node scripts/optimize-models.mjs --dry         print what it would save, write nothing
//   node scripts/optimize-models.mjs a.glb b.glb   only these files (profile picked from the path)
//     --force          also re-run on optimised files (quantization would compound: prefer originals)
//     --profile=NAME   profile (web | proc | prop) for files outside public/models
//     --out=DIR        write there instead of in place (manifest untouched)
//     --pos=N --uv=N   override position / texcoord quantization bits (tuning)
//
// Run it after scripts/build-models.mjs (procedural fleet) or scripts/import-models.mjs (web models
// + manifest); it updates the "bytes" / "textures" fields of public/models/web/manifest.json. The
// unoptimised originals stay in git history (the commit before the one that added this script).
//
// Profiles (what each consumer of the files needs):
//   web   public/models/web/*.glb, parsed on the CPU by liveryGeom.prepareModel, which de-indexes
//         them, adds the livery UV set and bakes the node transforms (where quantization puts its
//         dequantization scale / offset) back into float vertices before Cesium or three.js see
//         them, so the shaders' positionMC stays in metres. Positions 14 bit in one scene-wide
//         volume (identical grid for every mesh: no cracks; <= 2.2 mm error on a 73 m A380),
//         UVs 12 bit (UVs outside [0, 1] stay float), normals octahedral 8 bit (meshopt filter).
//   proc  public/models/*.glb (procedural fleet from scripts/build-models.mjs; a fallback when a web
//         model is unavailable). Cesium loads these files directly and the livery / rig shaders read
//         positionMC in metres and part ids / metres from TEXCOORD_0/1, so POSITION and TEXCOORD_0/1
//         stay float (no dequantization node transforms); colours 8 bit, livery UV (TEXCOORD_2)
//         14 bit, normals octahedral 8 bit (8 bit x / y / z in files with animations, see below).
//         Exact welding re-indexes the flat-shaded meshes.
//   prop  public/models/web/props/*.glb (airport vehicles, src/groundfx/props.js: plain Cesium
//         models without custom shaders): as web.
// Every profile keeps node names and the hierarchy (the rig looks nodes up by name), materials and
// attributes no material references (the procedural livery reads them). JPEG textures are kept as
// they are (WebP at a quality that keeps them intact is not smaller).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { NodeIO, Logger } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshoptCompression, EXTTextureWebP, KHRMeshQuantization } from "@gltf-transform/extensions";
import { dedup, prune, weld, reorder, quantize } from "@gltf-transform/functions";
import { MeshoptEncoder, MeshoptDecoder } from "meshoptimizer";
import sharp from "sharp";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODELS = path.join(ROOT, "public/models");
const MANIFEST = path.join(MODELS, "web/manifest.json");

// NORMAL is left out of every pattern: the meshopt writer (FILTER method) octahedral-encodes float
// normals with 8 bits, smaller and more even than quantizing x / y / z
const PROFILES = {
  web: { quantizationVolume: "scene", quantizePosition: 14, quantizeTexcoord: 12, quantizeColor: 8, pattern: /^(POSITION|TEXCOORD_\d+|COLOR_\d+)$/ },
  proc: { quantizationVolume: "scene", quantizePosition: 14, quantizeTexcoord: 14, quantizeColor: 8, pattern: /^(COLOR_\d+|TEXCOORD_2)$/ },
  prop: { quantizationVolume: "scene", quantizePosition: 14, quantizeTexcoord: 12, quantizeColor: 8, pattern: /^(POSITION|TEXCOORD_\d+|COLOR_\d+)$/ },
};

const args = process.argv.slice(2);
const DRY = args.includes("--dry"), FORCE = args.includes("--force");
const OPT = Object.fromEntries(args.filter(a => /^--\w+=/.test(a)).map(a => a.slice(2).split("=")));
if (OPT.profile && !PROFILES[OPT.profile]) throw new Error(`unknown profile ${OPT.profile}`);
for (const P of Object.values(PROFILES)) {
  if (OPT.pos) P.quantizePosition = +OPT.pos;
  if (OPT.uv) P.quantizeTexcoord = +OPT.uv;
}

function profileOf(file) {
  if (OPT.profile) return OPT.profile;
  const rel = path.relative(MODELS, path.resolve(file)).split(path.sep).join("/");
  if (rel.startsWith("web/props/")) return "prop";
  if (rel.startsWith("web/")) return "web";
  if (!rel.includes("/") && !rel.startsWith("..")) return "proc";
  throw new Error(`${file}: not under public/models (pass --profile=web|proc|prop)`);
}

const glbs = dir => fs.readdirSync(dir).filter(f => f.endsWith(".glb")).map(f => path.join(dir, f));
const named = args.filter(a => !a.startsWith("--"));
const files = named.length ? named.map(f => path.resolve(f)) : [...glbs(MODELS), ...glbs(path.join(MODELS, "web")), ...glbs(path.join(MODELS, "web/props"))];

await MeshoptEncoder.ready;
await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.encoder": MeshoptEncoder, "meshopt.decoder": MeshoptDecoder });

const jsonOf = buf => JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString("utf8"));
const kb = n => `${(n / 1024).toFixed(0)} KB`;
const brotli = buf => zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }).length;

/** PNG -> lossless WebP (when smaller). Alpha is dropped where no material using the texture blends
 *  or masks with it (glTF ignores base-colour alpha on OPAQUE materials; other slots never use it). */
async function texturesToWebp(doc) {
  const desc = [];
  let any = false;
  const materials = doc.getRoot().listMaterials();
  for (const tex of doc.getRoot().listTextures()) {
    const mime = tex.getMimeType(), img = tex.getImage();
    if (!img) continue;
    const meta = await sharp(Buffer.from(img)).metadata();
    if (mime === "image/png") {
      const alphaUsed = materials.some(m => m.getBaseColorTexture() === tex && m.getAlphaMode() !== "OPAQUE");
      let s = sharp(Buffer.from(img));
      if (meta.hasAlpha && !alphaUsed) s = s.removeAlpha();
      const webp = await s.webp({ lossless: true, effort: 6 }).toBuffer();
      if (webp.length < img.byteLength) {
        tex.setImage(new Uint8Array(webp)).setMimeType("image/webp");
        if (tex.getURI()) tex.setURI(tex.getURI().replace(/\.png$/i, ".webp"));
        any = true;
      }
    }
    desc.push(`${tex.getMimeType()} ${meta.width}x${meta.height}`);
  }
  if (any) doc.createExtension(EXTTextureWebP).setRequired(true);
  return desc;
}

const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : null;
let manifestDirty = false;
let before = 0, after = 0, beforeBr = 0, afterBr = 0;
const rows = [];
for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  const src = fs.readFileSync(file);
  if (!FORCE && (jsonOf(src).extensionsUsed || []).includes("EXT_meshopt_compression")) { rows.push(`${rel}: already optimised (skipped)`); continue; }
  const profile = profileOf(file);
  const doc = await io.readBinary(new Uint8Array(src));
  doc.setLogger(new Logger(Logger.Verbosity.WARN));
  // Cesium reads animation samplers without de-normalising them, so files with animations (the
  // procedural rotors / propellers) get no meshopt filters (the quaternion filter would store
  // normalised int16 rotations): their normals are quantized to 8 bit x / y / z instead.
  const filter = !doc.getRoot().listAnimations().length;
  const Q = { ...PROFILES[profile] };
  if (!filter) Object.assign(Q, { pattern: new RegExp(Q.pattern.source.replace("^(", "^(NORMAL|")), quantizeNormal: 8 });
  await doc.transform(
    // keepUniqueNames / keepAttributes / keepLeaves: node names and the procedural livery's
    // attributes (TEXCOORD_0..2, COLOR_0: no material references them) must survive
    dedup({ keepUniqueNames: true }),
    prune({ keepAttributes: true, keepLeaves: true, keepExtras: true, keepIndices: true, keepSolidTextures: true }),
    weld(),
    reorder({ encoder: MeshoptEncoder, target: "size" }),
    quantize({ ...Q, cleanup: true }),
  );
  const M = EXTMeshoptCompression.EncoderMethod;
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: filter ? M.FILTER : M.QUANTIZE });
  // int8 normals (octahedral or not) need KHR_mesh_quantization even where positions stay float
  // (quantize() only declares it for quantized positions)
  doc.createExtension(KHRMeshQuantization).setRequired(true);
  const textures = await texturesToWebp(doc);
  const out = Buffer.from(await io.writeBinary(doc));
  const b0 = brotli(src), b1 = brotli(out);
  before += src.length; after += out.length; beforeBr += b0; afterBr += b1;
  rows.push(`${rel.padEnd(44)} ${profile.padEnd(4)} ${kb(src.length).padStart(7)} -> ${kb(out.length).padStart(7)} (-${((1 - out.length / src.length) * 100).toFixed(0)}%)   brotli ${kb(b0).padStart(7)} -> ${kb(b1).padStart(7)}`);
  if (DRY) continue;
  if (OPT.out) { fs.mkdirSync(OPT.out, { recursive: true }); fs.writeFileSync(path.join(OPT.out, path.basename(file)), out); continue; }
  fs.writeFileSync(file, out);
  // keep the manifest's descriptive fields true
  if (manifest) for (const group of [manifest.aircraft, manifest.props]) for (const e of Object.values(group || {})) {
    if (e?.file && path.resolve(ROOT, "public", e.file) === file) {
      e.bytes = out.length;
      if (Array.isArray(e.textures)) e.textures = textures;
      manifestDirty = true;
    }
  }
}
const NOTE = "Files are optimised by scripts/optimize-models.mjs (EXT_meshopt_compression, KHR_mesh_quantization, EXT_texture_webp); code that reads their bytes must decode them first (src/render/liveryGeom.js decodeGlb).";
if (manifestDirty) {
  if (Array.isArray(manifest.notes) && !manifest.notes.includes(NOTE)) manifest.notes.push(NOTE);
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + "\n");
}
console.log(rows.join("\n"));
if (before) console.log(`\ntotal ${kb(before)} -> ${kb(after)} (-${((1 - after / before) * 100).toFixed(0)}%); brotli ${kb(beforeBr)} -> ${kb(afterBr)}${DRY ? "   [dry run: nothing written]" : ""}`);
