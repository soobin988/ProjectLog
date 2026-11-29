const extensionTypes = {
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain', '.md': 'text/markdown', '.log': 'text/plain',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.json': 'application/json',
  '.js': 'text/javascript', '.cjs': 'text/javascript', '.mjs': 'text/javascript', '.jsx': 'text/javascript',
  '.ts': 'text/plain', '.tsx': 'text/plain', '.py': 'text/plain', '.java': 'text/plain', '.go': 'text/plain',
  '.rs': 'text/plain', '.sql': 'text/plain', '.html': 'text/html', '.css': 'text/css', '.xml': 'application/xml',
  '.yaml': 'text/plain', '.yml': 'text/plain', '.toml': 'text/plain', '.rb': 'text/plain', '.php': 'text/plain', '.cs': 'text/plain'
};
const imageTypes = new Set(Object.values(extensionTypes).filter(type => type.startsWith('image/')));

function matchesFileType(bytes, type) {
  switch (type) {
    case 'application/zip':
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return ['504b0304', '504b0506'].includes(bytes.subarray(0, 4).toString('hex'));
    case 'application/pdf':
      return bytes.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'image/png':
      return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg':
      return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/gif':
      return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
    case 'image/webp':
      return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    default:
      return (type?.startsWith('text/') || ['application/json','application/xml'].includes(type)) &&
        !bytes.includes(0) && !['4d5a','7f45'].includes(bytes.subarray(0,2).toString('hex'));
  }
}

module.exports = { extensionTypes, imageTypes, matchesFileType };
