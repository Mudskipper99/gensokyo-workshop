export function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const envRepo = context && context.env && context.env.GITHUB_REPO;
  const repo = (envRepo && String(envRepo).trim()) || "Mudskipper99/gensokyo-workshop";
  const nocache = reqUrl.searchParams.get("nocache") === "1";

  let data = null;
  const rawUrl = `https://raw.githubusercontent.com/${repo}/main/index.json${nocache ? `?_t=${Date.now()}` : ""}`;
  try {
    const resp = await fetch(rawUrl, {
      headers: { "User-Agent": "gensokyo-workshop-edge/1.0" },
    });
    if (resp.ok) {
      data = await resp.json();
    }
  } catch {
    data = null;
  }

  if (!data) {
    const token = context && context.env && context.env.GITHUB_TOKEN;
    const apiHeaders = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "gensokyo-workshop-edge/1.0",
    };
    if (token) apiHeaders.Authorization = `Bearer ${token}`;
    try {
      const apiResp = await fetch(`https://api.github.com/repos/${repo}/contents/index.json?ref=main&_t=${Date.now()}`, {
        headers: apiHeaders,
      });
      if (apiResp.ok) {
        const meta = await apiResp.json();
        const bin = atob(String(meta.content || "").replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        data = JSON.parse(new TextDecoder("utf-8").decode(bytes));
      }
    } catch {
      data = null;
    }
  }

  if (!data || !Array.isArray(data.mods)) {
    data = { schema_version: 1, updated_at: "", repo, mods: [] };
  }

  const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
  const category = (reqUrl.searchParams.get("category") || "").trim().toLowerCase();
  const safety = (reqUrl.searchParams.get("safety") || "").trim().toLowerCase();

  let mods = data.mods.map((m) => {
    const copy = { ...m };
    delete copy.update_key_hash;
    return copy;
  });

  if (q) {
    mods = mods.filter((m) => {
      const hay = [m.title, m.author, m.description, m.filename, ...(m.autoloads || [])]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }
  if (category && category !== "all") {
    mods = mods.filter((m) => String(m.category || "").toLowerCase() === category);
  }
  if (safety === "safe" || safety === "zero_network") {
    mods = mods.filter((m) => m.security_level === "safe" || m.zero_network === true);
  }

  return new Response(
    JSON.stringify({
      ok: true,
      repo,
      updated_at: data.updated_at || "",
      gateway_limits: {
        max_direct_mb: 25,
        chunk_bytes: 3500000,
        external_allowed: true,
      },
      total: mods.length,
      mods,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": nocache ? "no-store" : "public, max-age=30",
      },
    }
  );
}
