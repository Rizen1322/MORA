import taglib from 'node-taglib-sharp';

const { ByteVector, File, Picture, PictureType, ReadStyle } = taglib;

export interface AudioTagPatch {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  year?: number | null;
  trackNo?: number | null;
  discNo?: number | null;
  lyrics?: string;
  artwork?: { data: Uint8Array; mime: string } | null;
}

export function writeFileTags(path: string, patch: AudioTagPatch): void {
  const file = File.createFromPath(path, undefined, ReadStyle.None);
  try {
    if (file.isPossiblyCorrupt) throw Error('Файл содержит повреждённые теги');
    const tag = file.tag;
    if (patch.title !== undefined) tag.title = patch.title;
    if (patch.artist !== undefined) tag.performers = patch.artist ? patch.artist.split(/\s*;\s*/).filter(Boolean) : [];
    if (patch.album !== undefined) tag.album = patch.album;
    if (patch.albumArtist !== undefined) tag.albumArtists = patch.albumArtist ? [patch.albumArtist] : [];
    if (patch.genre !== undefined) tag.genres = patch.genre ? patch.genre.split(/\s*;\s*/).filter(Boolean) : [];
    if (patch.year !== undefined) tag.year = patch.year ?? 0;
    if (patch.trackNo !== undefined) tag.track = patch.trackNo ?? 0;
    if (patch.discNo !== undefined) tag.disc = patch.discNo ?? 0;
    if (patch.lyrics !== undefined) tag.lyrics = patch.lyrics;
    if (patch.artwork !== undefined) {
      const other = tag.pictures.filter(picture => picture.type !== PictureType.FrontCover);
      if (patch.artwork) {
        const picture = Picture.fromData(ByteVector.fromByteArray(patch.artwork.data));
        picture.mimeType = patch.artwork.mime;
        picture.type = PictureType.FrontCover;
        tag.pictures = [picture, ...other];
      } else tag.pictures = other;
    }
    file.save();
  } finally { file.dispose(); }
}
