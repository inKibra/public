import { describe, expect, test } from 'bun:test';
import { MimeType } from '../constants/mime-type';
import { TypedFormData } from './typed-form-data';

const htmlFileInputDescription = {
  document: {
    allowableMimeTypes: [MimeType.TEXT_HTML],
  },
};

function expectCanonicalTextHtmlEssence(
  mimeType: string,
  caseName?: string,
): void {
  const [essence = ''] = mimeType.split(';', 1);
  expect(essence.trim().toLowerCase(), caseName).toBe(MimeType.TEXT_HTML);
}

describe('TypedFormData MIME parameter handling', () => {
  test('matches allowed MIME values by trimmed case-insensitive essence and exposes canonical TypedBlob metadata', async () => {
    const cases = [
      {
        name: 'charset parameter',
        requestedMimeType: 'text/html;charset=utf-8',
      },
      {
        name: 'case and whitespace around the essence',
        requestedMimeType: ' Text/HTML ; Charset=UTF-8 ',
      },
    ];

    for (const testCase of cases) {
      const files = new TypedFormData(htmlFileInputDescription);
      files.set(
        'document',
        new File(['<h1>Proof</h1>'], `${testCase.name}.html`, {
          type: testCase.requestedMimeType,
        }),
      );

      const uploaded = files.get('document');
      if (uploaded === null) {
        throw new Error(`Expected document file for ${testCase.name}`);
      }

      expect(uploaded.name, testCase.name).toBe(`${testCase.name}.html`);
      expect(uploaded.mimeType, testCase.name).toBe(MimeType.TEXT_HTML);
      expectCanonicalTextHtmlEssence(uploaded.type, testCase.name);
      expect(await uploaded.text(), testCase.name).toBe('<h1>Proof</h1>');
    }
  });

  test('canonicalizes parameterized MIME metadata when wrapping native FormData', () => {
    const formData = new FormData();
    formData.set(
      'document',
      new File(['<article>Proof</article>'], 'incoming.html', {
        type: 'text/html;charset=utf-8',
      }),
    );

    const files = TypedFormData.fromFormData(
      formData,
      htmlFileInputDescription,
    );
    const uploaded = files.get('document');
    if (uploaded === null) {
      throw new Error('Expected document file from native FormData');
    }

    expect(uploaded.name).toBe('incoming.html');
    expect(uploaded.mimeType).toBe(MimeType.TEXT_HTML);
    expectCanonicalTextHtmlEssence(uploaded.type);
  });
});
