// Compression middleware. Filters out SSE and multipart responses — those must
// stream un-buffered to preserve keep-alive streaming semantics.
import compression from "compression";

export function compress() {
  return compression({
    threshold: 1024,
    filter: (req, res) => {
      const type = res.getHeader("content-type");
      if (typeof type === "string") {
        if (/text\/event-stream/i.test(type)) return false;
        if (/multipart\//i.test(type)) return false;
        if (/application\/octet-stream/i.test(type)) return false;
      }
      if (res.getHeader("x-no-compress")) return false;
      return compression.filter(req, res);
    },
  });
}
