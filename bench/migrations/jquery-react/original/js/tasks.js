$(function () {
  var tasks = [];
  var filter = 'all';
  $('#tasks').html(
    '<form><input name="title" placeholder="Nueva tarea"><button>Añadir</button></form>' +
      '<p class="filters"><button data-filter="all">Todas</button><button data-filter="open">Pendientes</button></p>' +
      '<ul></ul><p class="count"></p><p class="error" role="alert"></p>',
  );
  function draw() {
    var $list = $('#tasks ul').empty();
    $.each(tasks, function (_, task) {
      if (filter === 'open' && task.done) return;
      $('<li>')
        .toggleClass('done', task.done)
        .append(
          $('<label>').append(
            $('<input type="checkbox">').prop('checked', task.done).data('id', task.id),
            $('<span>').text(task.title),
          ),
        )
        .appendTo($list);
    });
    var open = $.grep(tasks, function (t) {
      return !t.done;
    }).length;
    $('#tasks .count').text(open === 1 ? '1 pendiente' : open + ' pendientes');
  }
  $('#tasks').on('change', 'input[type=checkbox]', function () {
    var id = $(this).data('id');
    $.each(tasks, function (_, t) {
      if (t.id === id) t.done = !t.done;
    });
    draw();
  });
  $('#tasks').on('click', '[data-filter]', function () {
    filter = $(this).data('filter');
    draw();
  });
  $('#tasks').on('submit', 'form', function (event) {
    event.preventDefault();
    var $input = $(this).find('[name=title]');
    var title = $.trim($input.val());
    $('#tasks .error').text(title ? '' : 'Escribe una tarea.');
    if (!title) return;
    tasks.push({ id: Date.now(), title: title, done: false });
    $input.val('');
    draw();
  });
  $.getJSON('/api/tasks.php', function (data) {
    tasks = data;
    draw();
  });
});
