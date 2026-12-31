const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const API_VERSION = "2026-03-10";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function sanitizeSegment(str) {
  return (str || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function sanitizePath(subPath) {
  if (!subPath) return "";
  return subPath
    .split("/")
    .map(sanitizeSegment)
    .filter(Boolean)
    .join("/");
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "DoraTools-Image-Vault",
    "X-GitHub-Api-Version": API_VERSION,
  };
}

function buildCdnUrls(env, fullPath) {
  const { GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH } = env;
  const encodedPath = fullPath.split("/").map(encodeURIComponent).join("/");
  return {
    raw: `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/${encodedPath}`,
    jsdelivr: `https://cdn.jsdelivr.net/gh/${GITHUB_OWNER}/${GITHUB_REPO}@${GITHUB_BRANCH}/${encodedPath}`,
  };
}

async function listDirectory(env, repoPath) {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${repoPath}?ref=${env.GITHUB_BRANCH}`;
  const res = await fetch(url, { headers: ghHeaders(env) });

  if (res.status === 404) {
    return { exists: false, folders: [], images: [] };
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`GitHub API error (${res.status}): ${err}`);
  }

  const items = await res.json();
  if (!Array.isArray(items)) {
    return { exists: true, folders: [], images: [] };
  }

  const folders = [];
  const images = [];

  for (const item of items) {
    if (item.type === "dir") {
      folders.push({ name: item.name, path: item.path, coverUrl: null, previewUrls: [] });
    } else if (item.type === "file" && /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(item.name)) {
      const urls = buildCdnUrls(env, item.path);
      images.push({
        name: item.name,
        path: item.path,
        size: item.size,
        sha: item.sha,
        url: urls.jsdelivr,
        rawUrl: urls.raw,
      });
    }
  }

  // Populate lightweight album thumbnails (up to 4 images per folder)
  await Promise.all(
    folders.map(async (folder) => {
      try {
        const subUrl = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${folder.path}?ref=${env.GITHUB_BRANCH}`;
        const subRes = await fetch(subUrl, { headers: ghHeaders(env) });
        if (!subRes.ok) return;
        const subItems = await subRes.json();
        if (!Array.isArray(subItems)) return;
        const thumbs = subItems
          .filter((f) => f.type === "file" && /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(f.name))
          .slice(-4)
          .reverse()
          .map((f) => buildCdnUrls(env, f.path).jsdelivr);
        folder.previewUrls = thumbs;
        folder.coverUrl = thumbs[0] || null;
      } catch {}
    })
  );

  return { exists: true, folders, images };
}

async function putFile(env, repoPath, base64Content, commitMessage) {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${repoPath}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ message: commitMessage, content: base64Content, branch: env.GITHUB_BRANCH }),
  });
  if (!res.ok) throw new Error(`GitHub write failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function deleteFile(env, repoPath, sha, commitMessage) {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${repoPath}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ message: commitMessage, sha, branch: env.GITHUB_BRANCH }),
  });
  if (!res.ok) throw new Error(`GitHub delete failed (${res.status}): ${await res.text()}`);
  return res.json();
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

    const url = new URL(request.url);
    const baseDir = sanitizeSegment(env.BASE_UPLOAD_DIR || "image-vault");

    try {
      if (url.pathname === "/api/list" && request.method === "GET") {
        const creator = sanitizeSegment(url.searchParams.get("creator"));
        const id = sanitizeSegment(url.searchParams.get("id")).toUpperCase();
        const subFolder = sanitizePath(url.searchParams.get("folder") || "");
        if (!creator || id.length !== 6) {
          return json({ error: "Valid creator name and 6-character Joyland ID are required." }, 400);
        }
        const rootPath = `${baseDir}/${creator}_${id}`;
        const targetPath = subFolder ? `${rootPath}/${subFolder}` : rootPath;
        const data = await listDirectory(env, targetPath);
        return json({ root: rootPath, currentFolder: subFolder, ...data });
      }

      if (url.pathname === "/api/folder" && request.method === "POST") {
        const body = await request.json();
        const creator = sanitizeSegment(body.creator);
        const id = sanitizeSegment(body.id).toUpperCase();
        const parentFolder = sanitizePath(body.parentFolder || "");
        const newFolder = sanitizeSegment(body.folderName);
        if (!creator || id.length !== 6 || !newFolder) {
          return json({ error: "Creator, 6-char ID, and album name are required." }, 400);
        }
        const folderPath = [baseDir, `${creator}_${id}`, parentFolder, newFolder].filter(Boolean).join("/");
        const gitkeepPath = `${folderPath}/.gitkeep`;
        const checkUrl = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${gitkeepPath}?ref=${env.GITHUB_BRANCH}`;
        const existsRes = await fetch(checkUrl, { headers: ghHeaders(env) });
        if (!existsRes.ok) {
          await putFile(env, gitkeepPath, btoa(""), `[DoraTools] Create album ${folderPath}`);
        }
        return json({
          success: true,
          folder: {
            name: newFolder,
            relativePath: [parentFolder, newFolder].filter(Boolean).join("/"),
            path: folderPath,
            coverUrl: null,
            previewUrls: [],
          },
        });
      }

      if (url.pathname === "/api/upload" && request.method === "POST") {
        const body = await request.json();
        const creator = sanitizeSegment(body.creator);
        const id = sanitizeSegment(body.id).toUpperCase();
        const subFolder = sanitizePath(body.folder || "");
        // Root uploads are explicitly blocked
        if (!subFolder) {
          return json({ error: "Uploads must be saved inside an album folder, not root." }, 400);
        }
        const fileNameRaw = (body.fileName || "image.png").replace(/[^a-zA-Z0-9._-]/g, "_");
        const base64Content = (body.content || "").replace(/^data:image\/[a-zA-Z+]+;base64,/, "");
        if (!creator || id.length !== 6 || !base64Content) {
          return json({ error: "Creator, 6-char ID, and image content are required." }, 400);
        }
        const dotIdx = fileNameRaw.lastIndexOf(".");
        const baseName = dotIdx > 0 ? fileNameRaw.slice(0, dotIdx) : fileNameRaw;
        const ext = dotIdx > 0 ? fileNameRaw.slice(dotIdx).toLowerCase() : ".png";
        const uniqueName = `${baseName}_${Date.now().toString(36)}${ext}`;
        const repoPath = `${baseDir}/${creator}_${id}/${subFolder}/${uniqueName}`;
        const result = await putFile(env, repoPath, base64Content, `[DoraTools] Upload ${uniqueName}`);
        const urls = buildCdnUrls(env, repoPath);

        return json({
          success: true,
          image: {
            name: uniqueName,
            path: repoPath,
            size: result.content?.size || 0,
            sha: result.content?.sha || "",
            url: urls.jsdelivr,
            rawUrl: urls.raw,
          },
        });
      }

      if (url.pathname === "/api/delete" && request.method === "POST") {
        const body = await request.json();
        const repoPath = sanitizePath(body.path || "");
        const sha = (body.sha || "").trim();
        if (!repoPath || !sha) {
          return json({ error: "File path and sha are required to delete." }, 400);
        }
        await deleteFile(env, repoPath, sha, `[DoraTools] Delete ${repoPath}`);
        return json({ success: true });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message || "Internal server error" }, 500);
    }
  },
};
