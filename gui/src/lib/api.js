export async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`${url} -> HTTP ${response.status}`);
  }
  return response.json();
}

export async function fetchJsonWithDetail(url, options) {
  const response = await fetch(url, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const serverMessage =
      data && typeof data === "object"
        ? typeof data.detail === "string"
          ? data.detail
          : typeof data.error === "string"
            ? data.error
            : null
        : null;
    throw new Error(serverMessage || `${url} -> HTTP ${response.status}`);
  }

  return data;
}
