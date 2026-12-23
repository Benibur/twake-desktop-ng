// File and folder icons: the file-type set of Twake Drive NG (@linagora/twake-icons `getFileTypeIcon` for files,
// `FileTypeFolder` for folders), so a document looks the same in the Drive and in every list of this app.
import React from 'react';
import { Icon, FileTypeFolder, FileTypeSharedDrive, getFileTypeIcon } from '@linagora/twake-icons';

type SvgIcon = React.ComponentType<React.SVGAttributes<SVGSVGElement>>;

/** Icon component of an entry: folder, shared drive, or the type of the file (mime first, then the name's extension). */
export function fileTypeIcon(name: string, opts: { folder?: boolean; sharedDrive?: boolean; mime?: string | null } = {}): SvgIcon {
  if (opts.sharedDrive) return FileTypeSharedDrive;
  if (opts.folder) return FileTypeFolder;
  return getFileTypeIcon(name, opts.mime ?? undefined) as SvgIcon;
}

/** The icon of a file or folder in a list, in a fixed-width cell (`.fi`) so names stay aligned. */
export function FileIcon({ name, folder, sharedDrive, mime, size = 22 }: {
  name: string; folder?: boolean; sharedDrive?: boolean; mime?: string | null; size?: number;
}) {
  const kind = sharedDrive ? 'shared-drive' : folder ? 'folder' : 'file';
  return (
    <span className={`fi ${kind}`} data-testid="file-icon" data-kind={kind}>
      <Icon icon={fileTypeIcon(name, { folder, sharedDrive, mime })} size={size} aria-hidden />
    </span>
  );
}
