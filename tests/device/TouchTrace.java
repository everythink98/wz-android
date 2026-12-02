import android.os.SystemClock;
import android.view.InputEvent;
import android.view.InputDevice;
import android.view.MotionEvent;
import java.lang.reflect.Method;

// Runs as adb shell, without installing an instrumentation APK or changing App data.
public class TouchTrace {
  // Optional additional x/y pairs model multiple fingers in the same Android event.
  private static MotionEvent touchEvent(long down, long time, int action, String[] point) {
    if (point.length == 4) {
      MotionEvent event = MotionEvent.obtain(down, time, action,
          Float.parseFloat(point[2]), Float.parseFloat(point[3]), 0);
      event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
      return event;
    }
    if (point.length < 6 || point.length % 2 != 0) throw new IllegalArgumentException("Expected x/y pairs");
    int count = (point.length - 2) / 2;
    MotionEvent.PointerProperties[] properties = new MotionEvent.PointerProperties[count];
    MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[count];
    for (int i = 0; i < count; i++) {
      properties[i] = new MotionEvent.PointerProperties();
      properties[i].id = i;
      properties[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
      coords[i] = new MotionEvent.PointerCoords();
      coords[i].x = Float.parseFloat(point[2 + i * 2]);
      coords[i].y = Float.parseFloat(point[3 + i * 2]);
      coords[i].pressure = 1;
      coords[i].size = 1;
    }
    return MotionEvent.obtain(down, time, action, count, properties, coords, 0, 0,
        1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
  }

  public static void main(String[] args) throws Exception {
    Class<?> cls = Class.forName("android.hardware.input.InputManagerGlobal");
    Object manager = cls.getMethod("getInstance").invoke(null);
    Method inject = cls.getMethod("injectInputEvent", InputEvent.class, int.class);
    long start = SystemClock.uptimeMillis(), down = start;
    StringBuilder delivered = new StringBuilder();
    for (String point : args[0].split(";")) {
      String[] p = point.split(",");
      long time = start + Long.parseLong(p[0]);
      SystemClock.sleep(Math.max(0, time - SystemClock.uptimeMillis()));
      int action = Integer.parseInt(p[1]);
      // Sample time describes the requested motion; dispatch latency must not reshape its velocity.
      if (action == MotionEvent.ACTION_DOWN) down = time;
      MotionEvent event = touchEvent(down, time, action, p);
      delivered.append(SystemClock.uptimeMillis() - start).append(',').append(action)
          .append(',').append(event.getEventTime() - start).append(';');
      try {
        if (!(Boolean) inject.invoke(manager, event, 2)) throw new AssertionError("Injection failed");
      } finally {
        event.recycle();
      }
    }
    System.out.println(delivered);
  }
}
