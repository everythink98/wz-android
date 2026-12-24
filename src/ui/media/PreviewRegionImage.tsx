import { requireNativeComponent, type NativeSyntheticEvent, type ViewProps } from 'react-native';

type SourceSizeEvent = NativeSyntheticEvent<{ height: number; width: number }>;

export type PreviewRegion = {
  scale: number;
  viewport: {
    height: number;
    width: number;
    x: number;
    y: number;
  };
};

type PreviewRegionImageProps = ViewProps &
  PreviewRegion & {
    filePath: string;
    onSourceSize?: (event: SourceSizeEvent) => void;
    suspended: boolean;
  };

export const PreviewRegionImage = requireNativeComponent<PreviewRegionImageProps>('WzPreviewRegionImage');
