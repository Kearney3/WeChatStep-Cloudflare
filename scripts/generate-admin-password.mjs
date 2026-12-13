import { createHash, randomBytes } from "node:crypto";

const password = randomBytes(32).toString("base64url");
console.log("管理员密码（保存到密码管理器）");
console.log(password);
console.log("ADMIN_PASSWORD_HASH（复制到 Cloudflare Worker Secret）");
console.log(createHash("sha256").update(password).digest("hex"));
