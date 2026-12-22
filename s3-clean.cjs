require("dotenv").config();
const fs = require("fs"), path = require("path");
const { S3Client, HeadObjectCommand } = require("@aws-sdk/client-s3");
const s3 = new S3Client({ region: process.env.AWS_REGION });
const DEL = process.argv.includes("--delete");
const root = path.resolve(process.env.UPLOAD_DIR || "uploads");
const gb = n => (n / 1e9).toFixed(1) + " GB";
(async () => {
  let ok = 0, okB = 0, keep = 0, keepB = 0; const errs = {};
  for (const [dir, prefix] of [[root, "uploads/"], [path.join(root, "outputs"), "outputs/"]]) {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f), st = fs.statSync(p);
      if (!st.isFile() || Date.now() - st.mtimeMs < 864e5) continue;
      try {
        const h = await s3.send(new HeadObjectCommand({ Bucket: process.env.S3_BUCKET, Key: prefix + f }));
        if (h.ContentLength !== st.size) throw new Error("size differs");
        if (DEL) fs.unlinkSync(p);
        ok++; okB += st.size;
      } catch (e) {
        keep++; keepB += st.size;
        const k = prefix + " " + e.name + " " + e.message; errs[k] = (errs[k] || 0) + 1;
      }
    }
  }
  console.log(DEL ? "Deleted:" : "Safe to delete (in S3):", ok, "files,", gb(okB));
  console.log("Kept (not confirmed in S3):", keep, "files,", gb(keepB), errs);
})();
