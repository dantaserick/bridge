// Confere a integridade de um instalador NSIS gerado pelo `npm run dist`, igual
// ao que o proprio instalador faz ao abrir ("NSIS Error: Installer integrity
// check has failed"): CRC32 do arquivo, pulando os primeiros 512 bytes (o
// stub so comeca a somar no segundo bloco, ver exehead/fileform.c), ate os 4
// bytes finais, que guardam o CRC. Nasceu em 14/10/2026: o `Bridge Setup
// 0.20.2.exe` mudou NO DISCO depois do build (mesmo tamanho, mesmo mtime, hash
// diferente, `resources.pak` com CRC quebrado dentro do 7z) e o dono viu o erro
// ao instalar. Rodar antes de entregar, nunca so logo depois do build.
//
//   node scripts/verify-installer.mjs "release/Bridge Setup 0.20.2.exe"
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';

const path = process.argv[2];
if (!path) {
  console.error('uso: node scripts/verify-installer.mjs <instalador.exe>');
  process.exit(2);
}
const data = readFileSync(path);
const sig = data.indexOf(Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from('NullsoftInst', 'latin1')]));
if (sig < 0) {
  console.error('nao e um instalador NSIS: assinatura NullsoftInst ausente');
  process.exit(2);
}
const first = sig - 4;
const flags = data.readUInt32LE(first);
const following = data.readUInt32LE(first + 24);
const end = first + following;
if (end > data.length) {
  console.error(`arquivo truncado: o cabecalho promete ${end} bytes, tem ${data.length}`);
  process.exit(1);
}
const stored = data.readUInt32LE(end - 4);
const computed = crc32(data.subarray(512, end - 4)) >>> 0;
const sha = createHash('sha256').update(data).digest('hex');
const hex = (n) => n.toString(16).padStart(8, '0');
console.log(`${path}: ${data.length} bytes, sha256 ${sha}`);
console.log(`nsis: flags=${flags} crc gravado ${hex(stored)} calculado ${hex(computed)}`);
if (stored !== computed) {
  console.error('CRC DIVERGE: o instalador vai abrir com "NSIS Error". Gere de novo.');
  process.exit(1);
}
console.log('CRC confere.');
