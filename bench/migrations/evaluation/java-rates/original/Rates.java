import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/** Shipping rates: weight in kilos, zone and optional insurance. */
public class Rates {
  static final Map<String, BigDecimal> ZONES = new LinkedHashMap<>();

  static {
    ZONES.put("local", new BigDecimal("3.10"));
    ZONES.put("nacional", new BigDecimal("5.75"));
    ZONES.put("islas", new BigDecimal("9.90"));
  }

  /** The first kilo has a fixed price; each other half kilo that starts adds 0.85. Over 20 kg, 12 % more. */
  static BigDecimal price(BigDecimal kilos, BigDecimal base, BigDecimal insured) {
    BigDecimal total = base;
    BigDecimal over = kilos.subtract(BigDecimal.ONE);
    if (over.signum() > 0)
      total = total.add(over.divide(new BigDecimal("0.5"), 0, RoundingMode.CEILING).multiply(new BigDecimal("0.85")));
    if (kilos.compareTo(new BigDecimal("20")) > 0) total = total.multiply(new BigDecimal("1.12"));
    // Insurance: 1.5 % of the value, never less than one euro.
    if (insured.signum() > 0) total = total.add(insured.multiply(new BigDecimal("0.015")).max(BigDecimal.ONE));
    return total.setScale(2, RoundingMode.HALF_EVEN);
  }

  static void send(HttpExchange x, int status, String json) throws IOException {
    byte[] body = json.getBytes(StandardCharsets.UTF_8);
    x.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
    x.sendResponseHeaders(status, body.length);
    x.getResponseBody().write(body);
    x.close();
  }

  static Map<String, String> query(HttpExchange x) {
    Map<String, String> out = new LinkedHashMap<>();
    String raw = x.getRequestURI().getRawQuery();
    if (raw != null)
      for (String pair : raw.split("&")) {
        String[] kv = pair.split("=", 2);
        out.put(kv[0], kv.length > 1 ? URLDecoder.decode(kv[1], StandardCharsets.UTF_8) : "");
      }
    return out;
  }

  public static void main(String[] args) throws IOException {
    HttpServer server =
        HttpServer.create(new InetSocketAddress("127.0.0.1", Integer.parseInt(System.getenv("PORT"))), 0);
    server.createContext("/", x -> send(x, 404, "{\"error\":\"not_found\"}"));
    server.createContext("/zones", x -> send(x, 200, "[\"" + String.join("\",\"", ZONES.keySet()) + "\"]"));
    server.createContext("/rate", x -> {
      Map<String, String> q = query(x);
      BigDecimal base = ZONES.get(q.getOrDefault("zone", "nacional").toLowerCase());
      if (base == null) {
        send(x, 422, "{\"error\":\"zone\"}");
        return;
      }
      try {
        BigDecimal kilos = new BigDecimal(q.getOrDefault("kg", "").trim().replace(',', '.'));
        BigDecimal insured = new BigDecimal(q.getOrDefault("value", "0").trim().replace(',', '.'));
        if (kilos.signum() <= 0 || kilos.compareTo(new BigDecimal("50")) > 0 || insured.signum() < 0)
          throw new NumberFormatException();
        send(x, 200, "{\"kg\":\"" + kilos.toPlainString() + "\",\"price\":\"" + price(kilos, base, insured) + "\"}");
      } catch (NumberFormatException e) {
        send(x, 422, "{\"error\":\"number\"}");
      }
    });
    server.start();
  }
}
