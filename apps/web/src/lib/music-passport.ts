export interface PassportTrack {
  id: string;
  title: string;
  artist: string;
}

export interface PassportShare {
  label: string;
  share: number;
}

export interface PassportPeriod {
  playedMs: number;
  uniqueTracks: number;
  discoveryCount: number;
  genreCoverage: number;
  epochCoverage: number;
  genres: PassportShare[];
  epochs: PassportShare[];
  artists: PassportShare[];
  tracks: PassportTrack[];
  discoveries: (PassportTrack & { firstAt: number })[];
}

export interface MusicPassport {
  recent: PassportPeriod;
  periods: (PassportPeriod & { key: string })[];
  forgotten: (PassportTrack & { lastAt: number })[];
}
