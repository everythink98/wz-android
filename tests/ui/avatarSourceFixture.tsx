import { Text } from 'react-native';

export function Avatar({ contentSource }: { contentSource?: string }) {
  return <Text accessibilityLabel={`avatar source ${contentSource || 'missing'}`}>头像</Text>;
}
