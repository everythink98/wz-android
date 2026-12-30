import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { UserReference } from '@/domain/forum/models';
import { UserRoute } from '@/features/user/UserRoute';
import { UserRouteRuntimeProvider, type UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, render } from '../render';

const Stack = createNativeStackNavigator<RootStackParamList>();

export async function renderUserRoute(user: UserReference, runtime: UserRouteRuntimeValue) {
  const navigation = createNavigationContainerRef<RootStackParamList>();
  const tree = (value: UserRouteRuntimeValue) => (
    <UserRouteRuntimeProvider value={value}>
      <NavigationContainer ref={navigation}>
        <Stack.Navigator initialRouteName="MainTabs" screenOptions={{ headerShown: false, freezeOnBlur: true }}>
          <Stack.Screen name="MainTabs">{() => null}</Stack.Screen>
          <Stack.Screen name="User" component={UserRoute} />
          <Stack.Screen name="Topic">{() => null}</Stack.Screen>
          <Stack.Screen name="NotificationDetail">{() => null}</Stack.Screen>
        </Stack.Navigator>
      </NavigationContainer>
    </UserRouteRuntimeProvider>
  );
  const view = await render(tree(runtime), { wrapper: QueryTestWrapper });
  await act(() => navigation.navigate('User', { user }));
  return { view, navigation, update: (value: UserRouteRuntimeValue) => view.rerender(tree(value)) };
}
