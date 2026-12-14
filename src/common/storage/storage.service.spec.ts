import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventKind } from '@prisma/client';
import { StorageService } from './storage.service';
import { UploadContext } from './dto/request-upload-url.dto';

const mockGetSignedUrl = jest.fn().mockResolvedValue(['https://gcs.example.com/signed-upload']);

jest.mock('@google-cloud/storage', () => ({
  Storage: jest.fn().mockImplementation(() => ({
    bucket: jest.fn().mockReturnValue({
      file: jest.fn().mockReturnValue({
        getSignedUrl: mockGetSignedUrl,
        save: jest.fn(),
        delete: jest.fn(),
      }),
      getFiles: jest.fn().mockResolvedValue([[]]),
    }),
  })),
}));

describe('StorageService (EVENT_MEDIA Ticketed Events)', () => {
  let service: StorageService;
  let prisma: {
    user: { findUnique: jest.Mock };
    event: { findUnique: jest.Mock };
    hostProfile: { findUnique: jest.Mock };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      user: { findUnique: jest.fn() },
      event: { findUnique: jest.fn() },
      hostProfile: { findUnique: jest.fn() },
    };
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'gcs.projectId') return 'proj';
        if (key === 'gcs.bucket') return 'bucket';
        return undefined;
      }),
    } as unknown as ConfigService;

    service = new StorageService(
      configService,
      { get: jest.fn(), set: jest.fn() } as any,
      prisma as any,
      { getHostProfileIds: jest.fn().mockResolvedValue([]) } as any,
    );
  });

  it('issues events/ticketed-pre/cover/... key when admin uploads pre-creation EVENT_MEDIA without hostProfile', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'admin-1',
      role: { name: 'ATTENDEE' },
      adminRole: { name: 'SUPER_ADMIN' },
    });
    prisma.hostProfile.findUnique.mockResolvedValue(null);

    const res = await service.requestUploadUrl('fb-admin-1', {
      context: UploadContext.EVENT_MEDIA,
      mediaType: 'COVER',
      contentType: 'image/png',
    } as any);

    expect(res.key).toMatch(/^events\/ticketed-pre\/cover\/[0-9a-f-]+\.png$/);
    expect(res.uploadUrl).toBe('https://gcs.example.com/signed-upload');
  });

  it('allows SUPER_ADMIN / CITY_ADMIN for existing TICKETED_ONLY event and blocks non-admin', async () => {
    prisma.event.findUnique.mockResolvedValue({
      kind: EventKind.TICKETED_ONLY,
      hostProfile: null,
    });

    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'admin-2',
      role: { name: 'CITY_ADMIN' },
      adminRole: null,
    });

    const ok = await service.requestUploadUrl('fb-admin-2', {
      context: UploadContext.EVENT_MEDIA,
      mediaType: 'COVER',
      contentType: 'image/webp',
      resourceId: 'event-99',
    } as any);
    expect(ok.key).toMatch(/^events\/event-99\/cover\/[0-9a-f-]+\.webp$/);

    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'user-1',
      role: { name: 'HOST' },
      adminRole: null,
    });

    await expect(
      service.requestUploadUrl('fb-user-1', {
        context: UploadContext.EVENT_MEDIA,
        mediaType: 'COVER',
        contentType: 'image/jpeg',
        resourceId: 'event-99',
      } as any),
    ).rejects.toThrow(ForbiddenException);
  });
});
