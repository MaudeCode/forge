// Stop at the first oversized chunk. Each transport decides how to close the request.
export async function readBoundedBody(body: AsyncIterable<Buffer>, limit: number) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.length;
    if (length > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}
