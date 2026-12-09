import { NoSuchBucket, NoSuchKey, S3Client } from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import type { ArchiverError } from 'archiver';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { Readable } from 'stream';
import { text } from 'stream/consumers';
import tar from 'tar-stream';
import { beforeAll, describe, expect, it } from 'vitest';
import { S3ArchiveStreamError, s3ArchiveStream } from '../src';
import { createMockedFiles } from './mocks3Objects';

let s3MockClient: S3Client;

const manyKeys = Array.from({ length: 20 }, (_, index) => `many/file${index}.txt`);

function mockClient(options: { maxSockets?: number } = {}): S3Client {
    return new S3Client({
        forcePathStyle: true,
        region: 'us-east-1',
        credentials: { accessKeyId: '', secretAccessKey: '' },
        endpoint: 'http://localhost:9090',
        ...(options.maxSockets !== undefined && {
            requestHandler: { httpAgent: new http.Agent({ keepAlive: true, maxSockets: options.maxSockets }) },
        }),
    });
}

/* An object is open from its request until its body closes */
function trackOpenObjects(client: S3Client): { open: number; mostOpen: number } {
    const tracker = { open: 0, mostOpen: 0 };
    client.middlewareStack.add(
        (next, context) => async (args) => {
            if (context.commandName !== 'GetObjectCommand') {
                return next(args);
            }
            tracker.open += 1;
            tracker.mostOpen = Math.max(tracker.mostOpen, tracker.open);
            const result = await next(args);
            const body = (result.output as { Body?: unknown }).Body;
            if (body instanceof Readable) {
                body.once('close', () => {
                    tracker.open -= 1;
                });
            }
            return result;
        },
        { step: 'initialize' },
    );
    return tracker;
}

describe('s3-archive-stream tests', async () => {
    beforeAll(async () => {
        s3MockClient = mockClient();

        const mockS3Buckets = {
            ['mocked-bucket-1']: [
                'folder1/folder2/folder3/file1.txt',
                'folder1/folder2/folder3/file2.txt',
                'folder1/folder2/folder3/file3.txt',
                'test_file1.txt',
                'test_file2.txt',
                'test_file3.txt',
                'test_file4.txt',
            ],
            ['mocked-bucket-2']: ['test_file1.txt', 'test_file2.txt', 'test_file3.txt', 'test_file4.txt'],
            ['mocked-bucket-many']: manyKeys,
        };

        await createMockedFiles(s3MockClient, mockS3Buckets);
    });

    it('should zip files from a bucket', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test1.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToZip = [
            {
                name: 'my_archive_filename1.txt',
                s3Key: 'test_file1.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                name: 'my_archive_filename2.txt',
                s3Key: 'test_file2.txt',
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);

        // Check the entries
        expect(zip.getEntries().length).toBe(2);

        // Check the file contents
        const file1Contents = zip.readAsText(filesToZip[0].name);
        expect(file1Contents).toBe(`${filesToZip[0].s3BucketName}/${filesToZip[0].s3Key}`);
        const file2Contents = zip.readAsText(filesToZip[1].name);
        expect(file2Contents).toBe(`${filesToZip[1].s3BucketName}/${filesToZip[1].s3Key}`);
    });

    it('should zip files from multiple buckets', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test2.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToZip = [
            {
                name: 'my_archive_filename1.txt',
                s3Key: 'test_file1.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                name: 'my_archive_filename2.txt',
                s3Key: 'test_file2.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                name: 'my_archive_filename3.txt',
                s3Key: 'test_file3.txt',
                s3BucketName: 'mocked-bucket-2',
            },
            {
                name: 'my_archive_filename4.txt',
                s3Key: 'test_file4.txt',
                s3BucketName: 'mocked-bucket-2',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(
            { ['mocked-bucket-1']: s3MockClient, ['mocked-bucket-2']: s3MockClient },
            filesToZip,
        );
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);

        // Check the entries
        expect(zip.getEntries().length).toBe(4);

        // Check the file contents
        const file1Contents = zip.readAsText(filesToZip[0].name);
        expect(file1Contents).toBe(`${filesToZip[0].s3BucketName}/${filesToZip[0].s3Key}`);
        const file2Contents = zip.readAsText(filesToZip[1].name);
        expect(file2Contents).toBe(`${filesToZip[1].s3BucketName}/${filesToZip[1].s3Key}`);
        const file3Contents = zip.readAsText(filesToZip[2].name);
        expect(file3Contents).toBe(`${filesToZip[2].s3BucketName}/${filesToZip[2].s3Key}`);
        const file4Contents = zip.readAsText(filesToZip[3].name);
        expect(file4Contents).toBe(`${filesToZip[3].s3BucketName}/${filesToZip[3].s3Key}`);
    });

    it('should zip folders and files', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test3.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToZip = [
            {
                name: 'my_archive_filename1.txt',
                s3Key: 'test_file1.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                s3Dir: 'folder1/',
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);

        // Check the entries
        expect(zip.getEntries().length).toBe(4);

        // Check the file contents
        // @ts-expect-error
        const file1Contents = zip.readAsText(filesToZip[0].name);
        expect(file1Contents).toBe(`${filesToZip[0].s3BucketName}/${filesToZip[0].s3Key}`);
        const file2Contents = zip.readAsText('folder2/folder3/file1.txt');
        expect(file2Contents).toBe('mocked-bucket-1/folder1/folder2/folder3/file1.txt');
        const file3Contents = zip.readAsText('folder2/folder3/file2.txt');
        expect(file3Contents).toBe('mocked-bucket-1/folder1/folder2/folder3/file2.txt');
        const file4Contents = zip.readAsText('folder2/folder3/file3.txt');
        expect(file4Contents).toBe('mocked-bucket-1/folder1/folder2/folder3/file3.txt');
    });

    it('should zip folders when preserveFolderStructure=true', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test4.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToZip = [
            {
                s3Dir: 'folder1/',
                preserveFolderStructure: true,
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);

        // Check the entries
        expect(zip.getEntries().length).toBe(3);

        // Check the file contents
        const file2Contents = zip.readAsText('folder1/folder2/folder3/file1.txt');
        expect(file2Contents).toBe('mocked-bucket-1/folder1/folder2/folder3/file1.txt');
        const file3Contents = zip.readAsText('folder1/folder2/folder3/file2.txt');
        expect(file3Contents).toBe('mocked-bucket-1/folder1/folder2/folder3/file2.txt');
        const file4Contents = zip.readAsText('folder1/folder2/folder3/file3.txt');
        expect(file4Contents).toBe('mocked-bucket-1/folder1/folder2/folder3/file3.txt');
    });

    it('should strip folder structures by default', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test5.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToZip = [
            {
                s3Key: 'folder1/folder2/folder3/file1.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                s3Key: 'folder1/folder2/folder3/file2.txt',
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);

        // Check the entries
        expect(zip.getEntries().length).toBe(2);

        // Check the file contents
        const file1Contents = zip.readAsText('file1.txt');
        expect(file1Contents).toBe(`${filesToZip[0].s3BucketName}/${filesToZip[0].s3Key}`);
        const file2Contents = zip.readAsText('file2.txt');
        expect(file2Contents).toBe(`${filesToZip[1].s3BucketName}/${filesToZip[1].s3Key}`);
    });

    it('should preserve folder structure of files when preserveFolderStrucure:true', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test6.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToZip = [
            {
                s3Key: 'folder1/folder2/folder3/file1.txt',
                s3BucketName: 'mocked-bucket-1',
                preserveFolderStructure: true,
            },
            {
                s3Key: 'folder1/folder2/folder3/file2.txt',
                s3BucketName: 'mocked-bucket-1',
                preserveFolderStructure: true,
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);

        // Check the entries
        expect(zip.getEntries().length).toBe(2);

        // Check the file contents
        const file1Contents = zip.readAsText('folder1/folder2/folder3/file1.txt');
        expect(file1Contents).toBe(`${filesToZip[0].s3BucketName}/${filesToZip[0].s3Key}`);
        const file2Contents = zip.readAsText('folder1/folder2/folder3/file2.txt');
        expect(file2Contents).toBe(`${filesToZip[1].s3BucketName}/${filesToZip[1].s3Key}`);
    });

    it('should output a tar if format:tar', async () => {
        // Configure the output zip
        const outputArchiveName = './output_test7.tar';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        // Our selection of files we want in the archive
        const filesToTar = [
            {
                name: 'my_archive_filename1.txt',
                s3Key: 'test_file1.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                name: 'my_archive_filename2.txt',
                s3Key: 'test_file2.txt',
                s3BucketName: 'mocked-bucket-1',
            },
            {
                name: 'my_archive_filename3.txt',
                s3Key: 'test_file3.txt',
                s3BucketName: 'mocked-bucket-2',
            },
            {
                name: 'my_archive_filename4.txt',
                s3Key: 'test_file4.txt',
                s3BucketName: 'mocked-bucket-2',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToTar, { format: 'tar' });
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const tarFiles: Record<string, string> = {};

        // Setup tar extraction
        const extract = tar.extract();
        // Pipe the .tar to the extractor
        fs.createReadStream(outputArchiveName).pipe(extract);

        // Read the tar entries
        for await (const entry of extract) {
            tarFiles[entry.header.name] = await text(entry);
            entry.resume();
        }

        // Check the entries
        expect(Object.entries(tarFiles).length).toBe(4);

        // Check the file contents
        expect(tarFiles[filesToTar[0].name]).toBe(`${filesToTar[0].s3BucketName}/${filesToTar[0].s3Key}`);
        expect(tarFiles[filesToTar[1].name]).toBe(`${filesToTar[1].s3BucketName}/${filesToTar[1].s3Key}`);
        expect(tarFiles[filesToTar[2].name]).toBe(`${filesToTar[2].s3BucketName}/${filesToTar[2].s3Key}`);
        expect(tarFiles[filesToTar[3].name]).toBe(`${filesToTar[3].s3BucketName}/${filesToTar[3].s3Key}`);
    });

    it('should keep one object open at a time', async () => {
        const client = mockClient();
        const objects = trackOpenObjects(client);

        const archive = s3ArchiveStream(
            client,
            manyKeys.map((s3Key) => ({ s3Key, s3BucketName: 'mocked-bucket-many' })),
        );
        archive.resume();
        await new Promise((resolve) => archive.on('end', resolve));

        expect(objects.mostOpen).toBe(1);
    });

    it('should zip more objects than the client has sockets', async () => {
        const outputArchiveName = './output_many.zip';
        const file = fs.createWriteStream(outputArchiveName, 'utf-8');

        const archive = s3ArchiveStream(
            mockClient({ maxSockets: 2 }),
            manyKeys.map((s3Key) => ({ s3Key, s3BucketName: 'mocked-bucket-many' })),
        );
        await new Promise<void>((resolve) => {
            archive.pipe(file).addListener('finish', resolve);
        });

        const zip = new AdmZip(outputArchiveName);
        expect(zip.getEntries().length).toBe(manyKeys.length);
        expect(zip.readAsText('file19.txt')).toBe('mocked-bucket-many/many/file19.txt');
    });

    it('should error when a file does not exist', async () => {
        // This file does not exist in the bucket
        const filesToZip = [
            {
                s3Key: 'doesnt_exist.txt',
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        const error = await new Promise<ArchiverError | S3ArchiveStreamError>((resolve) => {
            archive.on('error', resolve);
        });
        expect(error).toBeInstanceOf(S3ArchiveStreamError);
        expect(error.name).toBe('FailedToGetS3ObjectStreamError');

        if ('originalError' in error) {
            expect(error.originalError).toBeInstanceOf(NoSuchKey);
        }
    });

    it('should error when a bucket does not exist', async () => {
        // This file does not exist in the bucket
        const filesToZip = [
            {
                s3Key: 'doesnt_exist.txt',
                s3BucketName: 'does-not-exist',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        const error = await new Promise<ArchiverError | S3ArchiveStreamError>((resolve) => {
            archive.on('error', resolve);
        });
        expect(error).toBeInstanceOf(S3ArchiveStreamError);
        expect(error.name).toBe('FailedToGetS3ObjectStreamError');

        if ('originalError' in error) {
            expect(error.originalError).toBeInstanceOf(NoSuchBucket);
        }
    });

    it('should error when a bucket was not provided for an entry', async () => {
        // This file does not exist in the bucket
        const filesToZip = [
            {
                s3Key: 'doesnt_exist.txt',
                s3BucketName: 'does-not-exist',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream({ 'mocked-bucket-1': s3MockClient }, filesToZip);
        const error = await new Promise<ArchiverError | S3ArchiveStreamError>((resolve) => {
            archive.on('error', resolve);
        });

        expect(error).toBeInstanceOf(S3ArchiveStreamError);
        expect(error.name).toBe('NoS3ClientProvidedForBucketError');
    });

    it('should error when attempting to zip a non-existing dir', async () => {
        // This file does not exist in the bucket
        const filesToZip = [
            {
                s3Dir: 'doesnt-exist/',
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        const error = await new Promise<ArchiverError | S3ArchiveStreamError>((resolve) => {
            archive.on('error', resolve);
        });

        expect(error).toBeInstanceOf(S3ArchiveStreamError);
        expect(error.name).toBe('FailedToListObjectsError');
    });

    it('should error when an s3 key is empty', async () => {
        // This file does not exist in the bucket
        const filesToZip = [
            {
                name: 'my_archive_filename1.txt',
                s3Key: '',
                s3BucketName: 'mocked-bucket-1',
            },
        ];

        // Create the archive stream
        const archive = s3ArchiveStream(s3MockClient, filesToZip);
        const error = await new Promise<ArchiverError | S3ArchiveStreamError>((resolve) => {
            archive.on('error', resolve);
        });

        expect(error).toBeInstanceOf(S3ArchiveStreamError);
        expect(error.name).toBe('InvalidS3KeyError');
    });

    it('should emit an error when an s3 object stream breaks mid-download', async () => {
        const server = http.createServer((req, res) => {
            res.writeHead(200, { 'content-length': '1048576', 'x-amz-checksum-crc32': 'AAAAAA==' });
            res.write(Buffer.alloc(1024));
            setTimeout(() => req.socket.destroy(), 100);
        });
        await new Promise<void>((resolve) => server.listen(0, resolve));
        const { port } = server.address() as AddressInfo;

        const client = new S3Client({
            forcePathStyle: true,
            region: 'us-east-1',
            credentials: { accessKeyId: '', secretAccessKey: '' },
            endpoint: `http://localhost:${port}`,
        });

        const archive = s3ArchiveStream(client, [{ s3Key: 'broken.txt', s3BucketName: 'any-bucket' }]);
        archive.resume();
        const error = await new Promise((resolve) => archive.on('error', resolve));
        server.close();

        expect(error).toBeInstanceOf(S3ArchiveStreamError);
    });
});
