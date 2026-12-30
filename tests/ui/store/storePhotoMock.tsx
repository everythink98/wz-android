import { jest } from '@jest/globals';
import { View } from 'react-native';

export const mockPhoto = jest.fn();

export function Image(props: Record<string, unknown>) {
  mockPhoto(props.recyclingKey);
  return <View {...props} testID="store-photo" />;
}

Image.getCachePathAsync = jest.fn<() => Promise<string | null>>().mockResolvedValue(null);
