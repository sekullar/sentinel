import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJsonWithDetail } from "../lib/api.js";

function normalizeLlmPayload(data) {
  const provider =
    data?.provider === "gemini" || data?.provider === "ollama"
      ? data.provider
      : "ollama";
  const models = Array.isArray(data?.models)
    ? data.models.filter((item) => typeof item === "string" && item.length > 0)
    : [];
  const geminiModel =
    typeof data?.gemini_model === "string" && data.gemini_model
      ? data.gemini_model
      : models[0] || "";
  const geminiKeyPresent = Boolean(data?.gemini_key_present);

  return {
    provider,
    geminiModel,
    geminiKeyPresent,
    models,
  };
}

export function useLlmConfig({ connected = false } = {}) {
  const [provider, setProvider] = useState(null); // "ollama" | "gemini" | null
  const [geminiModel, setGeminiModel] = useState("");
  const [geminiKeyPresent, setGeminiKeyPresent] = useState(true);
  const [models, setModels] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const loadedRef = useRef(false);
  loadedRef.current = loaded;
  const stateRef = useRef({ provider, geminiModel, models });
  stateRef.current = { provider, geminiModel, models };

  const loadConfig = useCallback(async (signal) => {
    try {
      const raw = await fetchJsonWithDetail("/api/llm", { signal });
      if (signal?.aborted) return;
      const next = normalizeLlmPayload(raw);
      setProvider(next.provider);
      setGeminiModel(next.geminiModel);
      setGeminiKeyPresent(next.geminiKeyPresent);
      setModels(next.models);
      setLoaded(true);
      setError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err?.message || String(err));
    }
  }, []);

  // Load on startup, and retry automatically if connection becomes available before first load
  useEffect(() => {
    if (loadedRef.current) return undefined;
    const controller = new AbortController();
    loadConfig(controller.signal);
    return () => controller.abort();
  }, [connected, loadConfig]);

  const updateLlm = useCallback(async (nextProvider, nextModel) => {
    const prev = stateRef.current;
    const targetProvider =
      nextProvider === "gemini" || nextProvider === "ollama"
        ? nextProvider
        : prev.provider || "ollama";
    const targetModel =
      typeof nextModel === "string"
        ? nextModel
        : prev.geminiModel || prev.models[0] || "";

    setProvider(targetProvider);
    if (targetProvider === "gemini" && targetModel) {
      setGeminiModel(targetModel);
    }
    setSaving(true);
    setError(null);

    const payload =
      targetProvider === "gemini" && targetModel
        ? { provider: targetProvider, gemini_model: targetModel }
        : { provider: targetProvider };

    try {
      const raw = await fetchJsonWithDetail("/api/llm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const next = normalizeLlmPayload(raw);
      setProvider(next.provider);
      setGeminiModel(next.geminiModel);
      setGeminiKeyPresent(next.geminiKeyPresent);
      setModels(next.models);
      setLoaded(true);
    } catch (err) {
      // Rollback to previous state on server/network error
      setProvider(prev.provider);
      setGeminiModel(prev.geminiModel);
      setError(err?.message || String(err));
    } finally {
      setSaving(false);
    }
  }, []);

  return {
    provider,
    geminiModel,
    geminiKeyPresent,
    models,
    loaded,
    saving,
    error,
    setProviderChoice: (nextProvider) => updateLlm(nextProvider),
    setModelChoice: (nextModel) => updateLlm("gemini", nextModel),
  };
}
