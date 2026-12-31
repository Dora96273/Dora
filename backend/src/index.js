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

// Preserves dots in filenames (e.g. .jpg, .png, .gitkeep) while blocking path traversal
function sanitizeRepoFilePath(fullPath) {
  if (!fullPath) return "";
  return fullPath
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .map((seg) => seg.replace(/[^a-zA-Z0-9._-]/g, "_"))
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
    return { exists: false, folders: [], images: [], allFiles: [] };
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`GitHub API error (${res.status}): ${err}`);
  }

  const items = await res.json();
  if (!Array.isArray(items)) {
    return { exists: true, folders: [], images: [], allFiles: [] };
  }

  const folders = [];
  const images = [];
  const allFiles = [];

  for (const item of items) {
    if (item.type === "dir") {
      folders.push({ name: item.name, path: item.path, coverUrl: null, previewUrls: [] });
    } else if (item.type === "file") {
      allFiles.push({ name: item.name, path: item.path, sha: item.sha });
      if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(item.name)) {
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
  }

  // Populate lightweight album thumbnails (up to 4 images per album)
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

  return { exists: true, folders, images, allFiles };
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

async function getFileSha(env, repoPath) {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${repoPath}?ref=${env.GITHUB_BRANCH}`;
  const res = await fetch(url, { headers: ghHeaders(env) });
  if (!res.ok) return null;
  const data = await res.json();
  return data.sha || null;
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
      // GET /api/list?creator=Dora&id=LEGOOW&folder=albumName
      if (url.pathname === "/api/list" && request.method === "GET") {
        const creator = sanitizeSegment(url.searchParams.get("creator"));
        const id = sanitizeSegment(url.searchParams.get("id")).toUpperCase();
        const album = sanitizeSegment(url.searchParams.get("folder") || "");
        if (!creator || id.length !== 6) {
          return json({ error: "Valid creator name and 6-character Joyland ID are required." }, 400);
        }
        const rootPath = `${baseDir}/${creator}_${id}`;
        const targetPath = album ? `${rootPath}/${album}` : rootPath;
        const data = await listDirectory(env, targetPath);
        return json({ root: rootPath, currentFolder: album, folders: data.folders, images: data.images });
      }

      // POST /api/folder (Top-level albums only — nested albums blocked)
      if (url.pathname === "/api/folder" && request.method === "POST") {
        const body = await request.json();
        const creator = sanitizeSegment(body.creator);
        const id = sanitizeSegment(body.id).toUpperCase();
        const parentFolder = sanitizeSegment(body.parentFolder || "");
        const newFolder = sanitizeSegment(body.folderName);

        if (parentFolder) {
          return json({ error: "Cannot create an album inside another album." }, 400);
        }
        if (!creator || id.length !== 6 || !newFolder) {
          return json({ error: "Creator, 6-char ID, and album name are required." }, 400);
        }

        const folderPath = `${baseDir}/${creator}_${id}/${newFolder}`;
        const gitkeepPath = `${folderPath}/.gitkeep`;
        const existingSha = await getFileSha(env, gitkeepPath);
        if (!existingSha) {
          await putFile(env, gitkeepPath, btoa(""), `[DoraTools] Create album ${folderPath}`);
        }
        return json({
          success: true,
          folder: {
            name: newFolder,
            relativePath: newFolder,
            path: folderPath,
            coverUrl: null,
            previewUrls: [],
          },
        });
      }

      // POST /api/upload (Root uploads blocked — album required)
      if (url.pathname === "/api/upload" && request.method === "POST") {
        const body = await request.json();
        const creator = sanitizeSegment(body.creator);
        const id = sanitizeSegment(body.id).toUpperCase();
        const album = sanitizeSegment((body.folder || "").split("/")[0]);
        if (!album) {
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
        const repoPath = `${baseDir}/${creator}_${id}/${album}/${uniqueName}`;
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

      // POST /api/delete (Deletes a single image, preserving dots in filename)
      if (url.pathname === "/api/delete" && request.method === "POST") {
        const body = await request.json();
        const repoPath = sanitizeRepoFilePath(body.path || "");
        if (!repoPath) {
          return json({ error: "Valid file path is required to delete." }, 400);
        }
        const sha = (body.sha || "").trim() || (await getFileSha(env, repoPath));
        if (!sha) {
          return json({ error: `File not found on GitHub: ${repoPath}` }, 404);
        }
        await deleteFile(env, repoPath, sha, `[DoraTools] Delete ${repoPath}`);
        return json({ success: true });
      }

      // POST /api/delete-album (Deletes all files inside an album folder)
      if (url.pathname === "/api/delete-album" && request.method === "POST") {
        const body = await request.json();
        const creator = sanitizeSegment(body.creator);
        const id = sanitizeSegment(body.id).toUpperCase();
        const album = sanitizeSegment(body.album || "");
        if (!creator || id.length !== 6 || !album) {
          return json({ error: "Creator, 6-char ID, and album name are required." }, 400);
        }
        const albumPath = `${baseDir}/${creator}_${id}/${album}`;
        const data = await listDirectory(env, albumPath);
        if (!data.exists) {
          return json({ error: "Album not found." }, 404);
        }
        // Delete sequentially to avoid GitHub API branch ref conflicts
        for (const file of data.allFiles) {
          await deleteFile(env, file.path, file.sha, `[DoraTools] Delete album ${album}`);
        }
        return json({ success: true, deletedCount: data.allFiles.length });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message || "Internal server error" }, 500);
    }
  },
};
