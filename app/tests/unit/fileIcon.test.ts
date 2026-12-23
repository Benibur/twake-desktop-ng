import { describe, expect, it } from 'vitest';
import { File, FileTypeFolder, FileTypeImage, FileTypePdf, FileTypeSharedDrive, FileTypeSheet, FileTypeSlide, FileTypeText, FileTypeVideo } from '@linagora/twake-icons';
import { fileTypeIcon } from '../../src/renderer/fileIcon';

describe('file icons (same set as Twake Drive NG)', () => {
  it('picks the file-type icon from the extension', () => {
    expect(fileTypeIcon('Rapport.docx')).toBe(FileTypeText);
    expect(fileTypeIcon('Notes.odt')).toBe(FileTypeText);
    expect(fileTypeIcon('Budget 2027.xlsx')).toBe(FileTypeSheet);
    expect(fileTypeIcon('export.csv')).toBe(FileTypeSheet);
    expect(fileTypeIcon('Présentation.pptx')).toBe(FileTypeSlide);
    expect(fileTypeIcon('Facture.PDF')).toBe(FileTypePdf);
    expect(fileTypeIcon('photo.jpg')).toBe(FileTypeImage);
    expect(fileTypeIcon('clip.mp4')).toBe(FileTypeVideo);
    expect(fileTypeIcon('LISEZMOI')).toBe(File);
  });
  it('prefers the mime type, then folders and shared drives', () => {
    expect(fileTypeIcon('scan', { mime: 'application/pdf' })).toBe(FileTypePdf);
    expect(fileTypeIcon('Projets', { folder: true })).toBe(FileTypeFolder);
    expect(fileTypeIcon('Équipe', { folder: true, sharedDrive: true })).toBe(FileTypeSharedDrive);
  });
});
