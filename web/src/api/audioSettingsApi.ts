import client from "./client";

export type AudioBackend = "saia" | "local" | "parakeet";

export interface AudioSettings {
  backend: AudioBackend;
  localEndpoint: string | null;
  localModel: string;
  diarize: boolean;
  parakeetEnabled: boolean;
  prompt: string | null;
}

export interface AudioSettingsUpdate {
  backend?: AudioBackend;
  localEndpoint?: string | null;
  localModel?: string;
  diarize?: boolean;
  parakeetEnabled?: boolean;
  prompt?: string | null;
}

export interface AudioSettingsResponse {
  settings: AudioSettings;
  hasGwdgKey: boolean;
  availableBackends: AudioBackend[];
}

export async function getAudioSettings(): Promise<AudioSettingsResponse> {
  const { data } = await client.get<AudioSettingsResponse>("/transcription/audio-settings");
  return data;
}

export async function updateAudioSettings(
  input: AudioSettingsUpdate
): Promise<AudioSettingsResponse> {
  const { data } = await client.put<AudioSettingsResponse>(
    "/transcription/audio-settings",
    input
  );
  return data;
}
